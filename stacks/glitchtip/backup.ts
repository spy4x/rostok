import { BackupConfig, VOLUMES_PATH } from "@scripts/backup"

const backupConfig: BackupConfig = {
  name: "glitchtip",
  // The database and the uploaded source maps. Valkey's folder rides along; nothing needs it back.
  sourcePaths: [`${VOLUMES_PATH}/glitchtip`],
  containers: {
    stop: "default",
  },
}

export default backupConfig
