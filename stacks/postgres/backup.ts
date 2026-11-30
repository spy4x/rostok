import { BackupConfig, VOLUMES_PATH } from "@scripts/backup"

// Stops the database, so the copy of its data folder is consistent, the same as the umami stack.
const backupConfig: BackupConfig = {
  name: "postgres",
  sourcePaths: [`${VOLUMES_PATH}/postgres`],
  containers: {
    stop: "default",
  },
}

export default backupConfig
