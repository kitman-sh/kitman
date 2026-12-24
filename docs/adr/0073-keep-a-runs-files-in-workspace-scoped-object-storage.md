# Keep a Run's files in Workspace-scoped object storage

- Status: Accepted, superseded in part by [ADR-0115](0115-store-run-files-compressed-and-search-them-across-runs.md)
- Date: 2026-10-25
- Amends: [ADR-0011](0011-use-effect-workflows-for-customer-hosted-workflow-orchestration.md) (raw logs stay out of Kitman unless a storage policy allows them: Run Files are that policy), [ADR-0050](0050-run-loops-as-effect-programs-on-runners.md) (a StepAttempt's Harness session is kept as a Run File), and the not yet landed ADR "Split the Runner RPC into replica, journal and capability groups" (its capability group gains the Run File procedures, additively)

## Context

A reviewer can't see what an agent did to a product. Kitman keeps an agent's Output, its Transcript and the checks Kitman ran, but not the screenshot of the screen it changed, the video of the test it ran or the page it built. Run artifacts hold only text and JSON in Postgres. A journal entry is capped at 256 KB, so a program can't keep anything larger either.

Kitman already has S3-compatible object storage, on a host under the web app's domain, behind a proxy that caps a request body at 100 MB. It has three uncoordinated users:

- Task assets, which presign uploads and downloads, then check size and SHA-256 on completion. The digest check reads the whole object into memory, through that proxy.
- The StepAttempt checkpoint's Harness session. The Runner sends it base64-encoded inside a Runner RPC message, and a second S3 client stores it under `step-checkpoints/<workspace>/`.
- Nothing else counts bytes. There is no quota, no limit on count, and nothing deletes objects when their Workspace goes.

Every download is presigned with `Content-Disposition: attachment`. Nothing can be shown in the page. The web app shares its session cookie with every host under its domain, so nothing an agent wrote may ever be rendered as a page on the storage host.

## Decision

- **A Run File is an immutable file a Run keeps.** Its bytes are in object storage and its record in Kitman. It belongs to one Workspace and one Run, and to the Run's Team and Task when the Run has them. A Step makes it: the program with `file`, an agent with the step tool `attach_file`, or a check Kitman ran. Who made it is kept, because a screenshot an agent attached is a claim and a video Kitman's check recorded is evidence.
- **Run Files hold what people look at or download, never structured data.** Kitman accepts images, videos, single-file HTML, plain text and logs, PDFs and archives such as traces. It refuses JSON and other structured data at the slot. A program's or agent's data is an Output, an artifact or an Activity result in Postgres, where Kitman validates it and pages read it without fetching a file.
- **One upload path for everyone:**
  1. The maker asks for an upload slot, under a live lease for that Run. It gives the name, the content type, the size and the SHA-256 it will upload.
  2. Kitman checks the lease, the type, the size limit, the Run's file count and the Workspace's quota. It records the file as `uploading` and reserves its bytes.
  3. Kitman returns one presigned PUT. A file over 64 MiB gets a multipart upload of 64 MiB parts instead, each part presigned. Part URLs are re-issued on request, under the same lease check.
  4. The maker uploads straight to object storage.
  5. The maker completes the slot. Kitman finishes any multipart upload and reads the object once over the stack's internal network, hashing as it streams. A size or digest that doesn't match, or image or video bytes that aren't the declared type, reject the file and delete the object.

  Completing also needs the live lease. A maker that loses its lease can't add a file to the Run.
- **Runners never hold storage credentials.** They get only presigned URLs, which expire in 15 minutes and name one object. A Runner can't get a slot for a Run it doesn't lease, whoever owns the Runner.
- **Keys are Kitman's, never the maker's:** `workspaces/<workspace>/runs/<run>/files/<file>`, where the file id is random. A key holds no name and no digest.
- **No de-duplication.** The same bytes arrive twice in practice only through retries and replays. A file's name makes those idempotent: within a program Step, or within an agent's StepAttempt, the same name with the same digest returns the file that already exists, and a different digest is refused. A digest never finds bytes outside its Run.
- **Reading follows the Transcript rule.** To see a Run File's content you need to see its Run and have ForgeContentAccess to its repository, because screenshots, logs and traces can show source. Someone who sees the Run without that access sees how many files it kept, and nothing else.
  - People read through the API with their ActorContext, and Loops with Agent Auth (the not yet landed ADR "Authorize agents only from state Kitman owns"). Both get presigned GETs that last 15 minutes. Each call that issues them is audited, with the actor and the file ids.
  - A Step's agent reads a failed check's log with its step credential: of its Run, or of a Run in its lineage on its branch, so a rebuild's agent sees why its Build's check failed, as does a Run that continues an earlier Run's ChangeRequest. Evidence is reused by tree, so the log may be another Run's of the same Team, which ran that check on that tree. Each URL is audited as the agent of the Runner that holds the attempt's lease; without a lease none is issued.
  - Any refusal, and any id from another Workspace, answers as not found. Errors name no keys.
- **Nothing an agent made is served as a page.** Every GET is presigned as an attachment, with the content type Kitman validated:
  - images and videos still play in `<img>` and `<video>`;
  - a single-file HTML preview is fetched as text and rendered in a sandboxed `srcdoc` frame, with scripts allowed and no same-origin access;
  - text and logs are fetched and shown as text;
  - anything else is a download.
- **Limits and quotas.** These are per deployment, with defaults:
  - a deployment may set what each Workspace stores in all: Run Files, Task assets and checkpoint sessions together. Unset, there is no quota (KIT-1003, as KIT-599 has no fixed caps);
  - a file is at most 2 GiB;
  - a Run keeps at most 200 files.

  A Run File past the quota first frees the bytes of files retention already expired, then expires the oldest evidence files of settled Runs, the Run that settled first first, as long as that makes room; their bytes are freed when they are marked, so the new file is kept at once. Otherwise the slot is refused: it is recorded with its reason and no bytes, so the Run shows that a file was not kept and why, and the maker gets a typed error with the numbers. A Step reading a check's log is told why when it was not kept.
- **An open Task keeps its evidence (KIT-1079).** A Run may name its own available Run Files as evidence on the Tasks it files. The Task links them and copies nothing. While the Task is not completed, canceled or a duplicate, neither retention nor pruning for the quota expires them, because whoever picks the Task up later still needs them. They still count in the quota, so once only such files are left to prune, a new file's slot is refused. After the Task closes, both rules apply again. A person may still remove a file, and data-lifecycle erasure still deletes it. Reading them follows the filing Run's Transcript rule; without that access a Task shows only their count.
- **Retention.** A Run File lasts as long as its Run, unless the Workspace keeps them for fewer days, counted from when the Run settles. An upload not completed when its Run settles is discarded. A person who can see a file's content may remove it, for example to remove a screenshot that shows a secret. A removed or expired file leaves a record of who removed it, or why it expired, and when.
- **Deletion has one path.** Retention, removal, and data-lifecycle erasure of a Workspace, Team or Task mark files for disposal. The worker deletes the objects, then frees their bytes from the quota, except for files expired to make room, whose bytes are freed when they are marked, and files retention expired whose bytes a new file needed first. A lifecycle case can't finish clean while any of its Run Files' objects remain. Erasing a Workspace also deletes everything under its key prefix.
- **Encryption at rest is the storage volume's, not a per-Workspace key.** Isolation comes from authorization and key scoping. An envelope key per Workspace under the keyring ([ADR-0061](0061-keep-secrets-in-kitman-under-an-envelope-keyring.md)) would cost the direct paths:
  - Kitman would have to decrypt every byte, so uploads and downloads would pass through the API and hit Cloudflare's 100 MB cap;
  - video seeking would break;
  - or the alternative is to hand data keys to Runners and browsers.

  It would protect only against the bucket leaking alone, since the API holds both the bucket and the keyring.
- **The checkpoint's Harness session becomes a Run File** that only Runners read. It is never listed to people and is deleted when its Run's checkpoints are forgotten. The session leaves the RPC message: the Runner uploads it through a slot and resumes from a presigned GET. Existing sessions keep their objects and become Run File records in a data migration.
- **Outputs and artifacts refer to files by id.** An Output field of the SDK's `RunFile` type holds `{ "runFile": "<id>" }`. Kitman refuses an Output that names a file the Run doesn't have, or one that isn't available, and the agent gets its one repair. An artifact lists the files it shows.
- **Storage is one adapter.** It presigns single and multipart uploads, streams digests, deletes by key and by prefix, and talks to RustFS over its internal address while presigning for its public one. Sandboxes and program processes may reach the public storage host, as they reach the Kitman API.

## Consequences

- Reviewers see screenshots, videos, walkthroughs and previews on the Run, the Step and the review page, labelled as the agent's claim or Kitman's evidence.
- Kitman now stores whatever agents capture, including source in logs and screenshots. The access rule, the retention setting and removal are what bound it, as they bound Transcripts.
- Completing a 2 GiB file reads 2 GiB on the node before the file is available.
- A single PUT can't be bounded in advance. An oversized upload is caught on completion and deleted, and Cloudflare caps any one request at 100 MB.
- Quota and count checks take a per-Workspace row lock when a slot is reserved, completed or freed.

## Not doing

Each of these would be reopened by the condition named after it.

- **Workspace volumes or file sync to move a Run between Runners.** The hidden git ref and the checkpoint session already carry a Step's state, and ADR-0011 keeps raw source out of Kitman. Reopen when a Step needs state that is neither in git nor in its Harness session, such as a built dependency cache too costly to rebuild.
- **A KV or SQL store per Run.** Activity results in the journal are a program's durable state. Reopen when a program needs to query its own state in ways replaying the journal can't afford.
- **Live shared filesystems or mounts** between Runners or into Kitman. Reopen when two Runners must work on one tree at the same time.
- **De-duplication across Runs.** Reopen when measured storage shows the same bytes repeated across Runs as a large share of a Workspace's usage. It would then be Workspace-scoped, with reference counts.
- **Per-Workspace envelope encryption.** Reopen when a Workspace needs keys it manages itself, when storage moves to a provider Kitman doesn't operate, or when erasure needs crypto-shredding as evidence.
- **Multi-file previews, such as a built site.** They need a cookieless origin of their own, outside the cookie domain. Reopen when single-file previews and links to preview deployments aren't enough.
- **An embedded trace viewer** for Playwright traces or rrweb recordings. A replay is a Step's captioned screenshots in order, plus its videos. Traces download, with the command that opens them. Reopen when reviewers regularly download traces to judge a Run.
- **Proxying uploads or downloads through the API.** Reopen only if object storage can't be reached by presigned URL from where Runners run.
