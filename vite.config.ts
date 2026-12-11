import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

export default defineConfig({
  base: "/ui-todo/",
  plugins: [tailwindcss()],
});
