# Use cases

These are fictional, neutral examples. They describe team shapes and workflows,
not customers, deployments, or measured results.

## A research and strategy team

A six-person strategy group runs agents over public filings, interviews, and
internal notes. Every Monday the agents produce a market scan, a competitor
brief, and a short list of questions for the week.

Without a library, the scans land in a chat channel. The analyst who needs last
quarter's version scrolls through threads or re-runs the prompt, and the team
cannot tell which figures were reviewed.

With Briefing Portal:

- each agent submits a draft with a title, type, tags, and provenance;
- an analyst opens the Workbench, reads the diff against the previous scan, and
  corrects or rejects it;
- the reviewed version is published to the library and appears in the team's
  Monday collection;
- a partner reads it on a phone before a call, and a client receives a scoped
  share link that expires.

The value is not that the agent writes faster. It is that the reviewed output
survives the week.

## A product engineering group

A platform team uses agents to draft incident reviews, architecture decision
records, and dependency upgrade notes. The drafts are useful, but they arrive
in different shapes and are easy to confuse with the approved record.

With Briefing Portal:

- incident reviews and ADRs arrive as drafts with the run and model recorded;
- a tech lead reviews the changeset diff and publishes only the approved
  version;
- rollback restores an earlier changeset if a later edit overreaches;
- the on-call engineer finds the last review of the same service through search
  and categories;
- the team keeps the original HTML and any attached diagrams together.

The library becomes the durable record of what the team decided, while the
agent remains a producer rather than an authority.

## A consultancy or agency

A small consultancy delivers research packs and design reviews to several
clients. Different agents produce different deliverables, and each client
expects a consistent presentation.

With Briefing Portal:

- each client gets its own instance, database, storage, and origins;
- the instance name, material, and footer are configured once at setup;
- agents render from the same stock patterns instead of inventing a layout for
  every deliverable;
- a principal reviews and publishes before anything is shared;
- the client receives a scoped link to one briefing, not an account in a shared
  workspace.

One instance per client keeps the isolation boundary explicit. The agency does
not need a multi-tenant billing system to keep client work apart.

## An internal platform team

A platform group runs agents that answer operational questions, open change
requests, and prepare handoffs. The agents need direction, not just a place to
write.

With Briefing Portal:

- a human sends a request from the Workbench; the agent sees it in its inbox;
- the agent replies with a changeset rather than a chat message;
- an approval-required action waits for a person instead of proceeding;
- the agent can append run events so the team can see what happened;
- the result is published, catalogued, and retrievable by the next person on
  call.

The portal is the shared surface between the people and the agents, while the
agent key's scopes bound what the agent can do.

## Common shape

| Moment | What happens |
|---|---|
| Produce | An agent submits HTML, assets, metadata, and provenance through REST or MCP |
| Review | A person reads the diff against the current changeset and the recorded run |
| Publish | A human, or a key with explicit `publish`, promotes the draft |
| Retrieve | A teammate finds it through the index, search, a collection, Today, or a share link |
| Revise | A new changeset is added; history is preserved and rollback remains possible |

Any team that recognises this loop is a plausible fit.

## When it is not the right fit

- **The output is a one-off answer.** If nobody needs to find it next month, a
  chat thread is cheaper.
- **The team wants a chatbot over its documents.** The portal does not run a
  model or generate answers from a corpus.
- **The requirement is a general wiki or drive.** The portal is an intake and
  retrieval library for agent output, not a document editor or file browser.
- **The requirement is a shared multi-tenant service.** One instance serves one
  team or client by design.
- **The data is regulated or controlled.** The project is not certified for CUI
  or similar regimes.

For the product-level comparison, see the [FAQ](faq.md). For a local example,
run the [getting started](getting-started.md) demo and open the synthetic
library.
