// @a5/plugin-diff-engine -

import type { PluginManifest } from '@a5/sdk';
import { defineConfigReloadHandler } from '@a5/sdk/runtime';
import {
  onChanged,
  onCreated,
  onDeleted,
  onMoved,
  onReadToolUse,
} from './hooks.js';
import { PLUGIN_NAME } from './state.js';
import { PLUGIN_DESCRIPTION } from './prompts.js';
import { DIFF_ENGINE_AUTONOMOUS_PERMISSIONS } from './permissions.js';
import { invalidateDiffEngineConfigCache } from './config.js';

export default function register(): PluginManifest {
  // Register config reload handler to invalidate cached config values
  defineConfigReloadHandler(async () => {
    invalidateDiffEngineConfigCache();
  });

  return {
    name: PLUGIN_NAME,
    version: '0.1.0',
    sdk_version: '^0.1.0',
    description: PLUGIN_DESCRIPTION,
    hooks: [onCreated, onChanged, onDeleted, onMoved, onReadToolUse],
    services: ['aci-summary', 'realtime-steering'],
    autonomous_permission_ceiling: DIFF_ENGINE_AUTONOMOUS_PERMISSIONS,
  };
}

// Make this payload type available to TS users that import the plugin module
// for type-driven introspection.
export type { WorkspaceAciNodeCreatedPayload } from '@a5/sdk';
