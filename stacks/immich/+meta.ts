// Stack metadata for `immich`.
//
// Photo library with machine learning and a kiosk slideshow. Web UI at `photos.${DOMAIN}`,
// kiosk at `kiosk.${DOMAIN}`, both behind Traefik. The compose file uses NVIDIA hardware:
// NVENC transcoding and the CUDA machine-learning image, so the host needs an NVIDIA GPU with
// the container toolkit (see the README).
//
// Variable shape:
//   - IMMICH_VERSION: image tag, the major version (`v4`) so an update never crosses a major.
//   - IMMICH_DB_PASSWORD, IMMICH_KIOSK_PASSWORD: secrets, generated at `stack add`.
//   - IMMICH_KIOSK_API_KEY: Immich API key. It can only be created in the Immich UI after the
//     first deploy, so it is optional here: leave it empty, deploy, create the key, put it in
//     `.env` and deploy again.
//   - IMMICH_KIOSK_EXCLUDED_PEOPLE: comma-separated Immich person IDs the kiosk never shows.
//
//   - PATH_PHOTOS: host folder of the photo library. Shared by name with other stacks, so it
//     stays one value per key in the server's .env. `server create` does not write it (only
//     the keys in SERVER_KEYS, cli/server-keys.ts), so this stack declares it.
//
// Server-level vars (TIMEZONE, VOLUMES_PATH) intentionally NOT declared here.

import type { StackMeta } from "@rostok/cli"
import { generatePassword } from "@rostok/cli"

export default {
  name: "immich",
  description: "Photo library with machine learning and kiosk slideshow (immich-app/immich)",
  category: "media",
  requires: ["traefik"],
  // Postgres runs as its own user: deploy must not chown its folder to PUID:PGID (#312).
  keepOwner: ["immich/postgres"],
  variables: [
    {
      key: "IMMICH_DOMAIN",
      question: "Public domain for Immich?",
      default: "photos.${DOMAIN}",
      required: true,
    },
    {
      key: "IMMICH_KIOSK_DOMAIN",
      question: "Public domain for the Immich kiosk slideshow?",
      default: "kiosk.${DOMAIN}",
      required: true,
    },
    {
      key: "IMMICH_VERSION",
      question: "Immich image tag?",
      default: "v4",
      required: false,
    },
    {
      key: "IMMICH_KV_IMAGE_TAG",
      default: "9@sha256:3add1a336a920ea54770a001ab6feb3da5fceea96a40373a3a2cd469b815f0b7",
      required: false,
    },
    {
      key: "IMMICH_DB_IMAGE_TAG",
      default:
        "19-vectorchord1.5.0-upgrade@sha256:0ea64a51f0357fe92ddcc1883c5a84787de27624000d0557c781bff3fad46e1e",
      required: false,
    },
    {
      key: "IMMICH_KIOSK_IMAGE_TAG",
      default: "0.48.1",
      required: false,
    },
    {
      key: "IMMICH_DB_PASSWORD",
      question: "Postgres password (auto-generated)?",
      default: () => generatePassword(32),
      required: true,
      secret: true,
    },
    {
      key: "IMMICH_KIOSK_PASSWORD",
      question: "Kiosk page password (auto-generated)?",
      default: () => generatePassword(16),
      required: true,
      secret: true,
    },
    {
      key: "IMMICH_KIOSK_API_KEY",
      question: "Immich API key for the kiosk (create it in Immich after the first deploy)?",
      required: false,
      secret: true,
    },
    {
      key: "IMMICH_KIOSK_EXCLUDED_PEOPLE",
      question: "Immich person IDs the kiosk must never show (comma-separated, may be empty)?",
      required: false,
    },
    {
      key: "PATH_PHOTOS",
      question: "Host path for the photo library?",
      default: "${VOLUMES_PATH}/photos",
      required: true,
    },
  ],
} satisfies StackMeta
