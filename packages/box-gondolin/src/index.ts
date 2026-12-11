export { isBlockedAddress } from "./address.ts";
export {
  ALPINE_INDEX_MAX_BYTES,
  ALPINE_INDEX_MAX_COMPRESSED_BYTES,
  type AlpinePackageIndex,
  AlpinePackagesMissing,
  alpineIndexUrls,
  alpineSource,
  type LoadAlpineIndexOptions,
  loadAlpinePackageIndex,
  missingAlpinePackages,
  missingFromIndex,
} from "./alpine-index.ts";
export {
  formatPackagesMissing,
  IMAGE_BUILD_EXIT,
  PACKAGES_MISSING_PREFIX,
  type PackagesMissingReport,
  parsePackagesMissing,
} from "./build-report.ts";
export {
  type CreateVm,
  createGondolinDriver,
  type GondolinDriverOptions,
  type GondolinExecProcess,
  type GondolinVm,
} from "./driver.ts";
export {
  BASE_PACKAGES,
  BROWSER_PACKAGES,
  type BuildImageOptions,
  type BuildImageResult,
  buildImage,
  CLAUDE_CODE_DOWNLOAD_BASE,
  claudeCodePlatform,
  createImageBuildConfig,
  type DownloadClaudeCodeOptions,
  type DownloadedClaudeCode,
  downloadClaudeCode,
  GIT_CONFIG,
  IMAGE_BROWSER_DIR,
  IMAGE_ENV,
  IMAGE_METADATA_FILE,
  IMAGE_RECIPE,
  ImageBuildAborted,
  type ImageBuildConfigInput,
  imageDir,
} from "./image.ts";
export {
  type AcquiredImageBuildLock,
  acquireImageBuildLock,
  browserBundleDirPrefix,
  cleanupImageLeftovers,
  IMAGE_BUILD_LOCK_FILE,
  type ImageBuildLockHolder,
  imageBuildLockPath,
  imageWorkDirPrefix,
  readImageBuildLock,
} from "./image-lock.ts";
export type { DriverDenyReason } from "./proxy.ts";
export {
  DEFAULT_CPUS,
  DEFAULT_MEMORY_MIB,
  DEFAULT_PATH,
  GATEWAY_HOST,
} from "./vm-options.ts";
