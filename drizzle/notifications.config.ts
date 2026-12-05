import { defineConfig } from "drizzle-kit";
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/services/notifications/schema.ts",
  out: "./drizzle/notifications",
  schemaFilter: ["notifications"],
});
