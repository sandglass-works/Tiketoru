#!/bin/sh
# worktree のテスト専用。指定されたマージ済み PR だけを返す。
printf '{"data":{"repository":{"b0":{"nodes":%s}}}}\n' "$WT_TEST_PRS"
