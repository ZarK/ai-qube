import type { ReviewLanePolicy, RoutedReviewHostId } from '../core/policy.js';
import {
  BUILTIN_PERFORMANCE_MATCH,
  BUILTIN_ROUTE_MAX_TURNS,
  BUILTIN_ROUTE_TIMEOUT_SECONDS,
  BUILTIN_SECURITY_MATCH,
  BUILTIN_UI_UX_MATCH,
  builtinFocusedReviewLanes,
} from './review_lane_catalog.js';

export const FRESH_SETUP_PERFORMANCE_MATCH = BUILTIN_PERFORMANCE_MATCH;
export const FRESH_SETUP_UI_MATCH = BUILTIN_UI_UX_MATCH;
export const FRESH_SETUP_SECURITY_MATCH = BUILTIN_SECURITY_MATCH;
export const FRESH_SETUP_ROUTE_TIMEOUT_SECONDS = BUILTIN_ROUTE_TIMEOUT_SECONDS;
export const FRESH_SETUP_ROUTE_MAX_TURNS = BUILTIN_ROUTE_MAX_TURNS;

export function defaultFreshSetupLanes(defaultHost: RoutedReviewHostId | null = null): ReviewLanePolicy[] {
  return builtinFocusedReviewLanes(defaultHost);
}
