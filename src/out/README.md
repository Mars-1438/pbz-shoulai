# src/out

这里的 `bundle.json` 只用于让 `src/tools/build-mod.js` 识别项目根目录。

当前动作资产的权威版本是 `src/tools/out/bundle.json`（12 段，274 骨骼），构建时会优先读取它；不要用本目录的旧版 bundle 覆盖。
