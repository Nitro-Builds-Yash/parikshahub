import { defineConfig } from "drizzle-kit";
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/services/scoring/schema.ts",
  out: "./drizzle/scoring",
  schemaFilter: ["scoring"],
});
