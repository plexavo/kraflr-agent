# History, patch diffing and variants

This step is required. Kraflr refuses leads and experiments until a history review is recorded.

## Fetch what you need

    git -C "<folder>" fetch --shallow-since="1 year ago"
    git -C "<folder>" rev-list --count HEAD

Ask for a span of time: a busy project makes hundreds of commits a week, so a few hundred commits may
cover only days. Without file contents, a year is small even for a very large project; contents arrive
when `git show` or `git diff` asks for them. For a quiet project, where a year holds little, use
`fetch --deepen=500` or `--unshallow`.

## Find the fixes

    git -C "<folder>" log -i --grep="secur\|overflow\|use-after-free\|out-of-bounds\|bypass\|sanitiz\|CVE" --oneline -- <directory>
    git -C "<folder>" log --oneline --since="1 year ago" -- <directory>

Security fixes are often quiet. Also look for: a new check or bounds test with a bland message, a test
added with a crashing input, a revert, several fixes to one file in a short time. Published advisories
and release notes name what was fixed; match them to commits.

## Diff each one

    git -C "<folder>" show <commit>

Answer in writing:

1. What could an attacker do before this change?
2. What was the root cause: which assumption was wrong?
3. Does the fix remove the cause, or block one path to it?

## Hunt the variants

- Other callers of the function that was fixed, and other implementations of the same interface.
- Sibling types or parsers written from the same pattern.
- The same operation where the new check is absent.
- A later change that moved or weakened the check.

Fetch the directories those lead to, one at a time.

## Record it

    kraflr agent note history_review --commits "a1b2c3d,e4f5a6b" \
      --looked-for "bounds fixes in the image decoders over the last year" \
      --found "Three fixes add a length check after allocation. The same allocation pattern remains in two other decoders with no check; reading those next." \
      --variants-checked "gif, webp"

Cite only commits you actually read. "No security fixes in this range" is a valid result: say which
range and how you searched, and cite the commits you did read.
