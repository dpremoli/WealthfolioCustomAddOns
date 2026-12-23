import { mergeConfig } from "vite";
import { addonViteConfig } from "../../../tooling/vite.addon";

// `addonViteConfig` builds src/addon.tsx; this add-on has no JSX. Merging keeps the rest of its `build`
// section (target, externals, output name), which passing `build` to `addonViteConfig` would replace.
export default mergeConfig(addonViteConfig(), { build: { lib: { entry: "src/addon.ts" } } });
