/**
 * PreToolUse で止める判定の一覧。足したら、テスト（tests/agent/hooks.test.ts）に MUST_DENY / MUST_ALLOW を足す。
 */
import { hookBypassCheck } from "./hook-bypass.ts";
import { mergeCheck } from "./merge.ts";
import { publicTextCheck } from "./public-text.ts";
import { secretFilesCheck } from "./secret-files.ts";
import type { Check } from "../lib/types.ts";

export const CHECKS: readonly Check[] = [secretFilesCheck, publicTextCheck, hookBypassCheck, mergeCheck];
