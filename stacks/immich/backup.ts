import { BackupConfig, PATH_MEDIA, VOLUMES_PATH } from "@scripts/backup"

const backupConfig: BackupConfig = {
  name: "immich",
  sourcePaths: [
    `${VOLUMES_PATH}/immich`,
    `${PATH_MEDIA}/photos`,
  ],
  // Never `immich/postgres`: Postgres 19 keeps its cluster in `postgres/19` and owns only that
  // folder on start, so a new owner on its parent locks it out (backup.test.ts). The runner reads
  // the database as root.
  pathsToChangeOwnership: [`${VOLUMES_PATH}/immich/model-cache`],
  containers: {
    stop: ["hl-immich-server", "hl-immich-machine-learning", "hl-immich-db", "hl-immich-kv"],
  },
}

export default backupConfig
