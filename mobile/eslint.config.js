// https://docs.expo.dev/guides/using-eslint/
const { defineConfig } = require('eslint/config');
const expoConfig = require("eslint-config-expo/flat");

module.exports = defineConfig([
  expoConfig,
  {
    ignores: ["dist/*"],
    settings: {
      // expo-splash-screen's build puts each `export` after a comment on the
      // same line, so eslint-plugin-import reads it as having no exports
      "import/ignore": ["node_modules[\\\\/]+@?react-native", "node_modules[\\\\/]+expo-splash-screen"],
      "import/resolver": {
        typescript: true,
        node: true,
      },
    },
  }
]);
