import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      {
        name: "aws-sdk-pure-js-xml-parser",
        enforce: "pre",
        load(id: string) {
          if (id.endsWith("/@aws-sdk/xml-builder/dist-es/xml-parser.browser.js")) {
            return `export { parseXML } from "@aws-sdk/xml-builder/dist-es/xml-parser.js";`;
          }
          return null;
        },
      },
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            GDRIVE_CLIENT_ID: "test-client-id",
            GDRIVE_CLIENT_SECRET: "test-client-secret",
            GDRIVE_REFRESH_TOKEN: "test-refresh-token",
            GDRIVE_ROOT_FOLDER_ID: "root-folder-1",
            S3_ACCESS_KEYS: JSON.stringify({
              testaccess: "testsecret1234567890",
              altaccess: "altsecret1234567890",
            }),
            UI_SESSION_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            // sha256("admin-pass")
            UI_PASSWORD_HASH: "b630f5d579dfef28c45ddf5e3c7a65f09ebca4d5b064a70c4203578c8667fdeb",
            MAX_CHUNKS_PER_GET: "45",
            S3_REGION: "us-east-1",
          },
        },
      }),
    ],
  };
});
