// Shared path safety for plugin tools, lifecycle maintenance and GUI.
export {
  ensureSafeMemoryRoot,
  ensureParentDirectoriesWithoutSymlinks,
  lstatPathWithoutSymlinks,
  lstatPathWithoutSymlinksIfPresent,
  sameFileIdentity,
} from '@a5/sdk/runtime';
