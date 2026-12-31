import { describe, expect, it } from "vitest";
import { parseConfig } from "@/server/config";

const env = {
  DATABASE_URL: "postgresql://localhost/shop",
  JWT_SECRET: "secret",
  BACKOFFICE_USER_IDS: "",
  AUTH_API_URL: "http://auth.test",
  AUTH_FRONT_URL: "http://login.test",
};

describe("suppressions de compte", () => {
  it("activées avec l'URL et le jeton", () => {
    const config = parseConfig({ ...env, AUTH_SERVICE_URL: "http://auth:8080", DELETION_TOKEN: "t" });
    expect(config.deletion).toEqual({ url: "http://auth:8080", token: "t" });
  });

  it.each([{}, { AUTH_SERVICE_URL: "http://auth:8080" }, { DELETION_TOKEN: "t" }])("désactivées avec %o", (extra) => {
    expect(parseConfig({ ...env, ...extra }).deletion).toBeNull();
  });
});
