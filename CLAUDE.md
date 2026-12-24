# finai

Personal finance tracker for a single-user homelab deployment. Node + TypeScript
API, React front end, one Docker image, published to `ghcr.io/caesay/finai`.

## Shape of the repo

```
packages/shared   @finai/shared — API contracts imported by both sides
apps/server       @finai/server — Fastify API, SQLite, AI assistant
apps/web          @finai/web    — Vite + React client
```

`npm run dev` runs all three with reload: `tsc --watch` on the shared package,
`tsx watch` on the server (it also watches `packages/shared/dist`), and Vite for
the client, which aliases `@finai/shared` to its TypeScript source.

## Conventions that are easy to get wrong

**No users, no auth.** Anything that can reach the front end is authorized; an
SSO reverse proxy sits in front of the deployment. Do not add login flows or
per-user scoping without being asked.

**Money is integer minor units.** Every amount crossing the wire or sitting in
the database is a whole number of cents. Negative means money left the account.
Format only at the edge, with `formatMoney` in `apps/web/src/lib/money.ts`.

**Everything is totalled in pounds.** `HOME_CURRENCY` in `@finai/shared` is GBP.
An account has one currency and its transactions are in it; `homeAmountMinor` is
the same amount in pounds. See Currencies.

**Account balances are derived**, never stored: `openingBalanceMinor` plus the
sum of the account's postings. Editing or deleting a transaction therefore
cannot desynchronise a balance.

**Timestamps are ISO-8601 strings** so they round-trip identically through
SQLite and Postgres.

## Ledger

The books are double entry. A `transactions` row is only a container; the money
is in its `postings`, which always sum to zero. A posting with an `accountId` is
a line on that account's statement and carries everything the bank said about it.
One without is what the money was for: a category, or uncategorized when
`categoryId` is null too. There are exactly two shapes:

- one account posting and one or more category postings (more than one is a split)
- two account postings and nothing else, which is a transfer

`TransactionRepository` is the only writer and checks the sum inside every write.
The exception is a transfer between two currencies: each posting is in its own
account's currency, so those only have to go in opposite directions.
Everything above it sees the `Transaction` contract instead: one row per account
posting, identified by the posting's id, with `splits` or `transfer` saying what
balances it. Category postings have the opposite sign to the account's, and that
is undone before they leave the repository.

Banks report a transfer as two rows. A likely pair is **suggested, never paired by
the ledger itself**: until the user or the assistant's review pairs it, both halves
count as ordinary income and spending. Pairing moves one account posting into the other's transaction, so
each keeps its own id, date, dedupe key and statement balance, and unpairing is
lossless apart from the categories. In one currency the halves have to cancel
exactly. In two they have to be worth about the same in pounds: within 3% to be
suggested and 10% to be paired.

`postings.account_id` has no `ON DELETE` action on purpose. Deleting an account
goes through the repository, which keeps the other half of its transfers.

## Currencies

`exchange_rates` holds what each currency was worth in pounds on a day. Conversions
are worked out in SQL as they are read (`db/repositories/exchange-rates.ts`) and
never stored, so editing a date or an amount cannot leave a stale one behind. A
transaction uses the rate of its own day; balances and subscription prices use the
newest there is.

`rates/service.ts` fetches from Fixer whatever days are missing: at startup, and
before every review, which is after every sync and import. The free plan allows
100 requests a month, so a day is only asked for if a foreign amount falls on it,
and all of its currencies are kept. Without a rate `homeAmountMinor` is null, the
row is left out of totals and `unconvertedCount` says so. It is never guessed.

Limits on rules and subscriptions are in pounds and compare converted amounts.

## Budgets

A budget belongs to a category, in pounds, and restarts from nothing every
1 January. The sums are in `budgets/schedule.ts` and `budgets/view.ts`, which
are pure; nothing about a balance is stored. The page and the chat both change one
through `budgets/assign.ts`.

- **Monthly** adds its amount each month. What is left carries forward and an
  overspend has to be earned back.
- **Annual** is all available from January and is drawn down.

`budget_assignments` holds changes, not months: each row is the budget from
`effective_month` until the next row, and a null amount stops it. A change can
apply to the whole year, from the month being viewed, or from next January.
Changing a year that is already over pins the following January first, so the
current year does not move.

The page shows every expense in the month on exactly one line. A category with no
budget goes into "Other". Categories have a `kind`: only `expense` ones can be
budgeted, and `income` ones are what budgets are compared with. Uncategorized
money counts as spending when it goes out and income when it comes in. The
comparison with income spreads annual budgets over the year and only informs;
nothing is blocked.

## CSV import

The assistant's only job is naming columns; `import/mapping.ts` does the
conversion mechanically, so the preview is exactly what gets written and a
column name the model invented is dropped rather than trusted.

When a statement carries a running balance, that balance is treated as the
truth:

- It is stored per transaction as `statementBalanceMinor` — the bank's own
  figure, never recomputed.
- It anchors the account's `openingBalanceMinor` to the balance before the
  earliest row, so the derived balance agrees with the bank.
- Where a row's amount does not explain the step between two balances,
  something upstream is missing or duplicated, and the import inserts a
  `kind: 'adjustment'` transaction carrying the difference. Those render red;
  they are never silently absorbed.
- It stands in as a dedupe key when the file has no reference column, since no
  two rows leave an account at the same figure on the same day for the same
  amount. Without a balance column rows stay unkeyed, so re-importing an
  overlapping statement will duplicate them.

A separately billed fee is folded into the transaction amount, because that is
what actually left the account and it is what makes the balance reconcile.

## Connections

A connection is an account aggregator holding credentials for one or more
remote accounts. LunchFlow is the only one today; only
`apps/server/src/connections/providers/` knows that, because everything above it
speaks the three-call `ConnectionProvider` interface — list accounts, list
transactions, read a balance — so a second aggregator is a new file there and an
entry in the registry.

Remote accounts are not accounts. Each one is reviewed and either linked to an
existing account, used to create a new one, or ignored; the assistant proposes
that mapping and defaults to creating rather than linking when it is unsure,
since linking the wrong account mixes two histories together. Nothing is
imported until the review is confirmed.

- A sync only asks for transactions dated on or after the newest one the
  account already holds, and enforces that on the way back in case the provider
  ignores the filter. An account with nothing in it takes full history instead.
- The dedupe key is `<provider>:<remote id>`, so an overlapping window costs
  nothing. Pending rows have no id, so they are never imported.
- `anchorBalance` re-derives the account's `openingBalanceMinor` from the
  provider's balance after each sync, which is what makes an account created
  from a partial feed agree with the bank. It defaults on for accounts a
  connection creates and off for accounts that already had history.
- Open banking consent lasts 90 days, so `disconnected` is a resting state, not
  a failure: it is recorded against the link and shown under the account on the
  Accounts page, because otherwise a dead feed looks like a quiet month.
- `CONNECTION_SYNC_INTERVAL_MINUTES` drives the background timer; 0 disables it.

## Import review

Every imported, synced or added transaction that arrives without a category goes
into `review_queue`, and `review/reviewer.ts` works through that in the
background. Callers import everything first and then call `app.reviewer.start()`,
so both halves of a transfer are there.

- Rules run first, over the whole queue. Then the assistant gets the oldest 100,
  cut back to whole days (`review/batch.ts`), and is reminded twice of anything it
  leaves uncategorized before the batch is let go.
- The queue is in the database. A review that fails keeps its batch, and the next
  sync, import or the button on the Decisions page picks it up. Without a key the
  rules still run and the rest waits.
- A review can only change its own batch, and a row leaves the queue as soon as
  the user deals with it, which is what stops the assistant overriding them.
- Balance adjustments are not reviewed.

**Rules** have a pattern and a category, or neither: then they are guidance, text
the assistant reads on every review. Either kind has a `note` for the reasoning.
Guidance is what the user said, so only the chat can write it. A
pattern can be limited to an account, a direction and a range of amounts, whose
size is compared without its sign. The newest matching rule wins. Rules **never apply to historic transactions**; the one exception is the
chat's `apply_rule`, because the user asked. The category posting's `rule_id` says
which rule chose it, and is lost when anything else sets the category.

A model writes the patterns, so `review/matching.ts` runs them in a `vm` context
with a timeout. Never run one directly: a bad one would hang the server.

**Decisions** are what the assistant did by itself in a review, each with a
confidence. They have already taken effect; approving only takes one off the list
and undoing puts things back (`review/undo.ts`). What it changes in the chat is what
the user asked for, so that is not a decision. It closes the decisions it replaces
and keeps the user's reason on them, and recent corrections are shown to later
reviews. A rule matching later imports adds no decision either.

A category it chose itself and nobody confirmed is marked `yourUnconfirmedGuess`
wherever it looks at history. Without that it takes its own guesses as evidence
and grows surer of them every month.

`review_runs` keeps the whole conversation of every batch, saved after each step,
and the Audit page shows it.

## Subscriptions

A subscription finds its own payments, by a pattern, limits on the amount, an
account and the length of its cycle (`subscriptions/match.ts`). A merchant is not
enough: Apple sells AppleCare monthly, a developer account yearly, and laptops. A
charge that fits but comes less than half a cycle after another is left out.

- Unlike rules, matching covers all of history, and `matchPayments` does it afresh
  after every change and import. What was linked or unlinked by hand is kept in
  `subscription_links` with another `source` and is never touched by it. A payment
  belongs to one subscription; live ones choose first, then archived, then suggested.
- The next payment, overdue and what was paid are derived from the links.
- The assistant only ever **suggests** them. `subscriptions/candidates.ts` finds
  charges with a rhythm and a review is shown those that touch its batch. "Find in
  history" is one long review of everything, recorded in `review_runs` with kind
  `subscriptions`. Dismissed suggestions are kept so they are not made again.
- An archived one still collects payments, because being charged after cancelling
  is worth knowing.

Everything that changes one goes through `subscriptions/service.ts`.

## Database

SQLite through Drizzle, opened in `apps/server/src/db/client.ts`. Migrations are
plain SQL in `apps/server/src/db/migrations.ts`, applied in order and recorded in
`schema_migrations`; they are append-only, so never edit one that has shipped.

Postgres is the intended growth path. Routes and services never touch SQL — they
go through the repositories in `apps/server/src/db/repositories/`, so a move
means rewriting `schema.ts`, `migrations.ts`, `client.ts` and the inside of the
repositories, and nothing else. `DATABASE_URL=:memory:` gives a throwaway
database, which is what the tests use.

## Audit

Changes are written to `audit_events`, attributed to `user`, `assistant` or
`system` (a bank sync). User edits are recorded too, but the Audit page filters
them out by default. Its other tab lists every import review with its transcript.

## Assistant

The Vercel AI SDK (`ai`) talks to the model, through OpenRouter by default, and
every call is billed per token to `AI_API_KEY`. `AI_MODEL` and `AI_REASONING`
pick the model and how hard it thinks (Claude Opus 5.6 at medium), and
`AI_BASE_URL` swaps OpenRouter for any OpenAI-compatible API. Only
`assistant/client.ts` knows which provider is in use; keep it that way. Without
a key everything except the assistant still works. For local development the key
goes in `apps/server/.env`, which is gitignored.

**The agent has no tools except ours.** The SDK offers a model only the tools a
request lists, and `assistant/tools.ts` is the only list, so there is no shell or
filesystem to switch off. It decides what transactions were for: categories, rules
and transfers. There is deliberately no tool that creates or deletes a transaction,
account or connection: those record what a bank did, and the assistant gets opinions
about them rather than authorship. A review may suggest subscriptions, but one that is
live is the user's and only the chat can change it. Budgets are the user's plans, so only the chat
can set them, never a review.

The same tools serve two scopes. A review gets the few it needs and has to give a
confidence. The chat gets all of them, because the user is directing it and has to
be able to have anything put right by talking. Every change goes through
`review/actions.ts`, which records and audits it. Tool calls run one at a time: a
model asks for several at once, and overlapping changes would be credited with each
other's effects.

A tool that cannot do what it was asked throws with an explanation. The SDK
hands that to the model as a failed result, so it can correct itself instead of
the turn dying.

Chat (`chat/service.ts`) is a loop of model calls and tool runs, capped at 40
steps. A model remembers nothing between requests, so `ChatStore` keeps two
copies of a conversation: the messages the UI shows, and the full history to
send back, saved after each finished step. That history is only reused while the
model, instructions and tools are unchanged, because some models refuse their
earlier reasoning otherwise; after a change the conversation restarts from its
visible messages. Keep anything that varies, such as the date, out of the system
prompt.

The CSV and account-linking questions are single calls through
`Assistant.complete`, which asks for JSON in a given schema. Not every model
enforces a schema, so callers check every value they read.

- Reasoning is set on the model, in `createModel`. OpenRouter's package ignores
  the AI SDK's own `reasoning` option without a warning.
- Provider errors carry the whole request. `toAssistantError` reduces them to a
  sentence so bank transactions never reach the log.

The sparkle on a transaction writes a question into the chat box and opens it.
It does not send: you choose whether it goes to the conversation already open or
a new one, and you can edit it first.

## Icons

Icons come from the **Icons8 MCP server**, style **`forma-light-sharp`**
("Forma Light Sharp") — thin, sharp-cornered line icons on a 24px grid, which
matches the hairline borders and 2px radii of the UI. Every new icon must come
from that same style so the set stays coherent.

Fetch with `mcp__icons8mcp__get_icon_svg` and inline the path into
`apps/web/src/components/icons.tsx`; icons are never loaded over the network.
Strip any hard-coded fill so they inherit `currentColor`.

The favicon is the one deliberate exception: `apps/web/public/favicon.svg` uses
Icons8 "Bot" in `forma-bold-filled-sharp`, because thin strokes turn to mush at
16px.

## Visual language

Dark and technical: near-black ground, hairline `#ffffff0d` borders, a single
cyan accent (`#22d3ee`), 2px radii, and uppercase letter-spaced monospace for
labels. Tokens live at the top of `apps/web/src/styles.css` — use them rather
than literal colours.

## Checks

`npm run build`, `npm run lint`, `npm test` all have to pass; CI runs them plus a
Docker build on every push, and publishes the image from `main`.
