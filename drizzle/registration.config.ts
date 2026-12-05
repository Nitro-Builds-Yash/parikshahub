import { defineConfig } from "drizzle-kit";
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/services/registration/schema.ts",
  out: "./drizzle/registration",
  schemaFilter: ["registration"],
});
