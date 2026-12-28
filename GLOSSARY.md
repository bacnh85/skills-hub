# Skills Hub

A self-hosted registry for authoring, curating, syncing, and distributing agent skills to humans and coding agents.

## Language

**Hub**:
A single self-hosted registry instance holding a **Catalog**, access policies, and runtime configuration.
_Avoid_: Portal, Server

### Catalog

**Catalog**:
The registry of **Skills**, **Skill Versions**, **Categories**, **Collections**, and **Tags** held by a **Hub**.
_Avoid_: Skill repo, skill store

**Skill**:
A named, versioned agent instruction bundle (`SKILL.md` and optional bundled files) with a lifecycle status (`draft`, `published`, or `deprecated`).

**Skill Version**:
An immutable semver snapshot of a **Skill**'s instructions, metadata, and bundled files with a review status (`pending`, `approved`, or `rejected`).

**Pin**:
A version constraint (`latest`, `major:N`, or `exact:X.Y.Z`) governing which approved **Skill Version** resolves for an assigned **Token**.

**Category**:
An optional single grouping that organizes a **Skill** in the **Catalog** and can be assigned to tokens.

**Collection**:
A curated set of **Skills** grouped across **Categories** for bulk assignment or distribution.

**Tag**:
A freeform normalized label attached to a **Skill** for filtering and search.

### Upstream Sync

**Source**:
An upstream origin (GitHub repository, Git URL, direct URL, or local directory) tracked by a **Hub** that supplies **Skills** into the **Catalog**.

**Upstream Sync**:
The process of fetching a **Source**, comparing discovered **Skills** against the **Catalog**, and applying updates without overwriting local edits or deleting upstream-removed **Skills**.

**Sync Mode**:
A **Source** policy (`all` or `selected`) determining whether full syncs import newly added upstream **Skills** or only update already-tracked ones.

### Access

**Token**:
A scoped personal credential minted by a human user or admin to authenticate coding agents and CLI clients to the **Hub**.

**Assignment**:
A rule linking a **Token** to a **Skill**, **Category**, or **Collection** together with a **Pin**, defining what the **Token** can see and resolve.

**Group Assignment**:
An admin-managed default rule linking an SSO group name to a **Skill**, **Category**, or **Collection** with a **Pin**, automatically copied onto newly minted **Tokens** for users in that group.

### AI Desk

**AI Desk**:
The **Hub**'s assistant and background review subsystem that inspects the **Catalog** and produces human-reviewed **Proposals** and **AI Jobs** without mutating the **Catalog** autonomously.

**Proposal**:
A structured **Catalog** change (`set_category`, `set_status`, `set_tags`, or `set_description`) suggested by the **AI Desk** that takes effect only when explicitly applied by an authorized human.

**AI Job**:
A queued background analysis task (`categorize`, `dedupe_review`, or `improve_descriptions`) run by the **AI Desk** against the **Catalog**, storing structured suggestions for human review.
