import { defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "vincentchong-dev",
		compatibilityDate: "2026-12-14",
		observability: {
			enabled: true,
			traces: {
				enabled: true,
			},
		},
	},
});
