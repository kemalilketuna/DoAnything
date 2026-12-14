import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import tailwindcss from "@tailwindcss/vite";
import { docsNav } from "./src/docs-nav.mjs";

const repo = "https://github.com/kemalilketuna/DoAnything";

export default defineConfig({
	site: "https://doanything-site.kemalilketuna.workers.dev",
	integrations: [
		starlight({
			title: "DoAnything",
			description: "Tell your coding agent what you want changed on a site; it writes a userscript your browser runs.",
			social: [{ icon: "github", label: "GitHub", href: repo }],
			editLink: { baseUrl: `${repo}/edit/main/site/` },
			// No terminal frame: its three dots draw a window title bar.
			expressiveCode: { defaultProps: { frame: "code" }, styleOverrides: { borderRadius: "6px" } },
			components: { Head: "./src/components/Head.astro", ThemeSelect: "./src/components/ThemeToggle.astro" },
			logo: { light: "../extension/assets/logo-page-light.svg", dark: "../extension/assets/logo-page.svg" },
			customCss: ["./src/styles/global.css"],
			sidebar: docsNav,
		}),
	],
	vite: { plugins: [tailwindcss()] },
});
