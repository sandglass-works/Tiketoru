/**
 * PreToolUse で止める判定の一覧。足したら、テスト（tests/agent/hooks.test.ts）に MUST_DENY / MUST_ALLOW を足す。
 * Codex にも同じものが効く（.codex/hooks/claude-hooks.sh が settings.json の hooks を流す）。
 */
import { browserOriginCheck } from "./browser-origin.ts";
import { designMemoCheck } from "./design-memo.ts";
import { hookBypassCheck } from "./hook-bypass.ts";
import { localCleanupCheck } from "./local-cleanup.ts";
import { mergeCheck } from "./merge.ts";
import { publicTextCheck } from "./public-text.ts";
import { secretFilesCheck } from "./secret-files.ts";
import { sharedGitCheck } from "./shared-git.ts";
import type { Check } from "../lib/types.ts";

export const CHECKS: readonly Check[] = [
  browserOriginCheck,
  secretFilesCheck,
  publicTextCheck,
  hookBypassCheck,
  mergeCheck,
  sharedGitCheck,
  localCleanupCheck,
  designMemoCheck,
];
