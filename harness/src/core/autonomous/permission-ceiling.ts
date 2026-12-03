// Compatibility surface for autonomous-ceiling callers. The underlying
// pattern language belongs to the permissions subsystem so PermissionManager
// and autonomous ceilings share one subsumption implementation.

export {
  matchesAny,
  matchesAnyWithExactJsonShape,
  subsumes,
  subsumesGlob,
} from '../permissions/subsumption.js';
