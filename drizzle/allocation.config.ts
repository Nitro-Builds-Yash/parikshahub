import { defineConfig } from "drizzle-kit";
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/services/allocation/schema.ts",
  out: "./drizzle/allocation",
  schemaFilter: ["allocation"],
});
