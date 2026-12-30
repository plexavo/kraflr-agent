# Getting the source in pieces

The exact commands, with your folder filled in, are under "Getting the source" in your instructions
and in `kraflr agent source`. If Kraflr already prepared a checkout or the researcher selected a local
clone, use it and skip to the history.

1. **Clone** with `--depth 1 --filter=blob:none --sparse`. This brings one commit, the list of every
   file, and only the top-level files' contents.
2. **Map** the repository before choosing anything:

       git -C "<folder>" ls-tree -r --name-only HEAD | wc -l
       git -C "<folder>" ls-tree -d --name-only HEAD
       git -C "<folder>" ls-tree -r --name-only HEAD -- <directory> | head -100

3. **Small repository** (under 20,000 files): `git -C "<folder>" sparse-checkout disable`.
   **Large one:** `git -C "<folder>" sparse-checkout set <dir> <dir>` for the first attack surface only.
4. **Register:** `kraflr agent source register`.
5. **Widen** when an include, an import, a call or a message definition leads outside what you have:

       git -C "<folder>" sparse-checkout add <dir>
       kraflr agent source widen --folders "<dir>" --reason "what in the code led there"

   Add the narrowest directory that answers the question. Add one, read it, then decide again.

Never run a plain `git clone` of the reviewed repository, `git sparse-checkout disable` on a large one,
or `git fetch --refetch`: each downloads far more than the review needs.

To check whether something exists anywhere in the repository without fetching it, you have the file
list only. If file names do not answer it, fetch the directory or record a proof gap.
