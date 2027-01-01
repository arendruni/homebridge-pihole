const js = require("@eslint/js");
const { defineConfig } = require("eslint/config");
const tseslint = require("typescript-eslint");

module.exports = defineConfig({
	files: ["**/*.ts"],
	extends: [js.configs.recommended, tseslint.configs.recommended],
});
