import { absPath, log } from "../+lib.ts"
import { PATH_APPS, USER } from "./src/+lib.ts"
import { BackupConfigProcessor } from "./src/config.ts"
import { BackupOperations } from "./src/operations.ts"
import { BackupReporter } from "./src/reporting.ts"
import { BackupConfigState, BackupContext, BackupResult, BackupStatus } from "./src/types.ts"
import { readEnvVar, systemEnv } from "@spy4x/server/config/env"

/**
 * Optional dependencies for testing {@link BackupRunner} without real backups or process exits.
 */
export interface BackupRunnerDeps {
  context?: BackupContext
  operations?: Pick<
    BackupOperations,
    | "manageContainers"
    | "changeOwnership"
    | "performResticBackup"
    | "runAfterSuccess"
    | "calculateRepositorySizes"
  >
  reporter?: Pick<BackupReporter, "sendStartSignal" | "sendNotification" | "printConsoleReport">
  loadConfigurations?: () => Promise<BackupConfigState[]>
  exit?: (code: number) => void
}

/**
 * Main backup orchestration class
 */
export class BackupRunner {
  private context: BackupContext
  private operations: NonNullable<BackupRunnerDeps["operations"]>
  private reporter: NonNullable<BackupRunnerDeps["reporter"]>
  private loadConfigs: () => Promise<BackupConfigState[]>
  private exit: (code: number) => void

  constructor(deps: BackupRunnerDeps = {}) {
    this.context = deps.context ?? this.initializeContext()
    this.operations = deps.operations ?? new BackupOperations(this.context.backupsPassword)
    this.reporter = deps.reporter ?? new BackupReporter(this.context)
    this.loadConfigs = deps.loadConfigurations ??
      (() =>
        BackupConfigProcessor.loadConfigurations(
          this.context.stacksPath,
          this.context.configsPath,
        ))
    this.exit = deps.exit ?? ((code: number) => Deno.exit(code))
  }

  /**
   * Main entry point for running the backup process
   */
  async run(): Promise<void> {
    const startTime = Date.now()
    log(`[${new Date().toISOString()}] Starting backup process for: ${this.context.serverName}`)

    // Send /start signal to healthchecks (if configured)
    await this.reporter.sendStartSignal()

    let backups: BackupConfigState[] = []

    try {
      // Load and validate configurations
      backups = await this.loadConfigurations()

      if (backups.length === 0) {
        console.error("No backup configs found")
        await this.reporter.sendNotification(this.createEmptyResult(0))
        this.exit(1)
        return
      }

      // Process each backup
      await this.processBackups(backups)

      // Calculate repository sizes
      log("--------- Calculating repository sizes ---------")
      await this.operations.calculateRepositorySizes(backups, this.context.backupsOutputBasePath)

      // Calculate total duration
      const durationMs = Date.now() - startTime
      const durationMinutes = Math.floor(durationMs / 60000)
      const durationSeconds = Math.floor((durationMs % 60000) / 1000)

      log(
        `--------- Total backup duration: ${durationMinutes}m ${durationSeconds}s ---------`,
      )

      // Generate and send report
      const result = this.buildResult(backups, durationMs)
      this.reporter.printConsoleReport(result)
      await this.reporter.sendNotification(result)

      // Exit with appropriate code
      const failedCount = result.totalCount - result.successCount
      if (failedCount > 0) {
        this.exit(1)
        return
      }
    } catch (error) {
      console.error("Fatal error during backup process:", error)
      try {
        const result = this.buildFatalResult(backups, error, Date.now() - startTime)
        await this.reporter.sendNotification(result)
      } catch (notifyError) {
        console.error("Failed to send fatal error notification:", notifyError)
      }
      this.exit(1)
    }
  }

  /**
   * Initializes the backup context with environment variables
   */
  private initializeContext(): BackupContext {
    return {
      serverName: readEnvVar(systemEnv, "SERVER_NAME"),
      backupsOutputBasePath: absPath(readEnvVar(systemEnv, "PATH_BACKUPS"), USER),
      backupsPassword: readEnvVar(systemEnv, "BACKUPS_PASSWORD"),
      ntfyUrl: readEnvVar(systemEnv, "NTFY_URL_BACKUPS", { optional: true }),
      ntfyAuth: readEnvVar(systemEnv, "NTFY_TOKEN_BACKUPS", { optional: true }),
      stacksPath: absPath(`${PATH_APPS}/stacks`, USER),
      configsPath: absPath(`${PATH_APPS}/configs/backup`, USER),
      healthchecksUrl: readEnvVar(systemEnv, "HEALTHCHECKS_BACKUP_URL", { optional: true }), // Optional
    }
  }

  /**
   * Loads all backup configurations from stacks and server configs
   */
  private async loadConfigurations(): Promise<BackupConfigState[]> {
    return await this.loadConfigs()
  }

  /**
   * Processes all backup configurations
   */
  private async processBackups(backups: BackupConfigState[]): Promise<void> {
    for (const backup of backups) {
      const backupStartTime = Date.now()
      log(`--------- ${backup.name} ---------`)

      // Skip a config that failed to load or does not validate; the report still gets its time.
      if (
        backup.status === BackupStatus.ERROR || !BackupConfigProcessor.validateAndNormalize(backup)
      ) {
        backup.durationMs = Date.now() - backupStartTime
        continue
      }

      // Execute backup workflow
      await this.executeBackupWorkflow(backup)

      // Mark as successful if no errors occurred
      if (backup.status === BackupStatus.IN_PROGRESS) {
        backup.status = BackupStatus.SUCCESS
      }

      // After the workflow's `finally` restarted the containers, and only on success.
      await this.operations.runAfterSuccess(backup)

      // Record duration
      backup.durationMs = Date.now() - backupStartTime
      const durationSeconds = (backup.durationMs / 1000).toFixed(1)
      log(`Completed in ${durationSeconds}s`)
    }
  }

  /**
   * Executes the complete backup workflow for a single backup
   */
  private async executeBackupWorkflow(backup: BackupConfigState): Promise<void> {
    try {
      // Stop containers
      await this.operations.manageContainers(backup, "stop")

      if (this.isBackupFailed(backup)) return

      // Change ownership
      await this.operations.changeOwnership(backup)

      if (this.isBackupFailed(backup)) return

      // Perform backup
      await this.operations.performResticBackup(backup, this.context.backupsOutputBasePath)

      if (this.isBackupFailed(backup)) return
    } catch (error) {
      backup.status = BackupStatus.ERROR
      backup.error = `Unexpected error: ${error}`
      backup.errorAtStep = "workflow"
    } finally {
      // Always restart containers, even if backup failed. An exception here (no `docker` to run)
      // fails this backup only: the remaining backups and the report must still run.
      if (backup.containers?.stop && backup.containers.stop.length > 0) {
        try {
          await this.operations.manageContainers(backup, "start")
        } catch (error) {
          const err = `Could not start containers: ${error}`
          console.error(`[START] ${err}`)
          backup.status = BackupStatus.ERROR
          backup.error = backup.error ? `${backup.error}; ${err}` : err
          backup.errorAtStep ??= "start"
        }
      }
    }
  }

  /**
   * Checks if a backup has failed
   */
  private isBackupFailed(backup: BackupConfigState): boolean {
    return backup.status === BackupStatus.ERROR
  }

  /**
   * Builds the final backup result
   */
  private buildResult(backups: BackupConfigState[], durationMs: number): BackupResult {
    const successCount = backups.filter((b) => b.status === BackupStatus.SUCCESS).length
    const backupsWithSize = backups.filter((b) => b.sizeGB !== undefined)
    const totalSizeGB = backupsWithSize.reduce((sum, backup) => sum + (backup.sizeGB || 0), 0)

    return {
      backups,
      successCount,
      totalCount: backups.length,
      totalSizeGB,
      durationMs,
    }
  }

  /**
   * Builds a failure result for an uncaught fatal error, keeping any already-processed
   * backup states and adding a fatal entry so Healthchecks receives `/fail` and ntfy alerts.
   */
  private buildFatalResult(
    backups: BackupConfigState[],
    error: unknown,
    durationMs: number,
  ): BackupResult {
    const message = (error instanceof Error ? error.message : String(error)) ||
      "Unknown fatal error"
    const fatalEntry: BackupConfigState = {
      name: "backup-runner",
      fileName: "+main.ts",
      sourcePaths: [],
      status: BackupStatus.ERROR,
      error: message,
      errorAtStep: "fatal",
    }
    return this.buildResult([...backups, fatalEntry], durationMs)
  }

  /**
   * Creates an empty result for when no configurations are found
   */
  private createEmptyResult(durationMs: number): BackupResult {
    return {
      backups: [],
      successCount: 0,
      totalCount: 0,
      totalSizeGB: 0,
      durationMs,
    }
  }
}

// Create and run the backup process
if (import.meta.main) {
  await new BackupRunner().run()
}
