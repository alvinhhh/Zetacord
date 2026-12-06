# Declarative macros

`/macro` adds optional advanced templates alongside existing tags and literal custom commands. A macro is named JSON with a bounded list of text and variable operations. It cannot call other commands, run code, access files, fetch URLs, change roles, moderate members, or send messages to another channel.

## Commands and permissions

- `/macro run name arguments`: run a macro privately. Arguments are optional.
- `/macro list`: list macro names permitted by your current roles.
- `/macro set name json`: create or replace a macro; requires Manage Server.
- `/macro show name`: download the complete configuration; requires Manage Server.
- `/macro remove name`: remove the configuration and all its variables/cooldowns; requires Manage Server.

Names use 1–32 lowercase letters, digits, underscores, or hyphens. Authoring permission is fetched again from Discord. Each run also requires the original configuring member to remain in the server with Manage Server, and the invoking member to retain required roles and permission to view/send in the invocation channel. A different staff member can replace a macro to become its configuring member.

All command replies and macro output are ephemeral. Every reply disables member, role, everyone, and reply mentions. Macro runs do not post public messages. Restricted macro names are hidden from other members' lists, and unavailable names use the same run error. Manage Server members can inspect the declarative configuration; stored member values are not exposed by the show command.

## First macro

Create a per-member visit counter with a conditional response:

```json
{
  "steps": [
    {"increment": {"scope": "member", "key": "visits"}},
    {
      "if": {
        "condition": {"compare": "gte", "values": [{"get": {"scope": "member", "key": "visits"}}, 3]},
        "then": [{"say": "Visit {var.member.visits}: welcome back, {user.name}."}],
        "else": [{"say": "Visit {var.member.visits}: hello, {user.name}."}]
      }
    }
  ],
  "cooldownSeconds": 5
}
```

`roles` optionally contains up to ten role IDs as strings; any listed role permits invocation. An empty or omitted list permits all eligible members. `cooldownSeconds` is 5–3600 seconds, default 5, independently scoped to each macro and invoking member. Replacing a macro preserves its variables and cooldowns. Removing it deletes those variables before its name can be reused.

## Steps

Each step has exactly one action:

```json
{"say": "Text with {arg1} and {var.member.score}"}
```

```json
{"set": {"scope": "member", "key": "score", "value": 10}}
```

```json
{"increment": {"scope": "rule", "key": "total", "by": 1}}
```

```json
{"if": {"condition": true, "then": [{"say": "Yes"}], "else": [{"say": "No"}]}}
```

`set.value`, `increment.by`, `say`, and `if.condition` accept expressions. Increment defaults to 1 and requires a numeric current value (missing means 0). Say steps join their outputs with newlines. A macro that produces no visible text replies `Macro completed.`. Then/else branches may be empty; else defaults to empty. Conditions use boolean truthiness: zero, false, null, and empty text are false; nonempty text, including the text `false`, is true.

## Expressions

Literal values are text, finite numbers, booleans, or null. An expression object has one form:

| Form | Result |
| --- | --- |
| `{"arg": 1}` | First whitespace-separated argument; indices 1–20; missing means empty text |
| `{"args": true}` | Full argument text |
| `{"user": "id"}` / `{"user": "name"}` | Invoking member's ID or username |
| `{"server": "name"}` / `{"server": "count"}` | Server name or member count |
| `{"get": {"scope":"member","key":"score","default":0}}` | Scoped persistent value; default is a literal, omitted means 0 |
| `{"number": {"arg":1}}` | Strict conversion of a plain decimal string or number |
| `{"math":"add","values":[1,2]}` | Safe arithmetic |
| `{"compare":"gte","values":[3,2]}` | Comparison |
| `{"choose":["red","blue"]}` | One randomly chosen expression |
| `{"all":[true,false]}` / `{"any":[true,false]}` | Short-circuit boolean composition |
| `{"not":false}` | Boolean negation |

Math operations are `add`, `sub`, `mul`, `div`, `min`, and `max` with 2–10 numeric operands; `round` and `abs` take one. Subtraction and division evaluate left to right. Math does not coerce argument text: use `number` explicitly. Decimal conversion accepts forms such as `12`, `-2.5`, and `.5`; exponent, hexadecimal, executable-looking text, empty strings, infinity, and division by zero are rejected. Operands and results must stay within -1000000000 to 1000000000 and be finite.

Comparisons are `eq`, `neq`, `lt`, `lte`, `gt`, `gte`, and `contains`, always with two operands. Equality is strict and type-sensitive. Ordering requires numbers; contains requires text and is case-sensitive. Choose, all, and any accept 1–10 expression choices.

Example safe arithmetic using arguments:

```json
{
  "steps": [
    {"set":{"scope":"member","key":"sum","value":{"math":"add","values":[{"number":{"arg":1}},{"number":{"arg":2}}]}}},
    {"say":"Result: {var.member.sum}"}
  ]
}
```

## Text tokens

Literal text expressions substitute these tokens once:

`{arg1}` through `{arg20}`, `{args}`, `{user.id}`, `{user.name}`, `{server}`, `{server.count}`, `{var.rule.key}`, and `{var.member.key}`.

Missing argument/variable tokens become empty text. Unknown tokens remain literal. Substituted arguments, usernames, and variable values are never reinterpreted as expressions or further template tokens. This keeps text such as `$(command)`, braces, or script snippets inert. Whitespace separates arguments; quote parsing and named arguments are not supported. There are at most 20 arguments, each up to 100 characters, with 500 characters in total.

## Variable scopes and privacy

A `rule` variable belongs to this guild and this named macro; executions by different members intentionally share it. A `member` variable additionally belongs to the invoking member. Its subject is implicit: authors cannot specify another member, another macro, another guild, or a dynamic lookup key. Member variables never fall back to rule variables. Another macro cannot read them even if it uses the same key. Authoring is trusted: a staff-authored step can intentionally copy the invoking member's value into a shared rule variable. Member scope prevents direct addressing of someone else's state; it does not enforce information-flow separation inside an authored macro. Keys use 1–32 lowercase letters, digits, and underscores, starting with a letter.

Variable values are text up to 500 characters, bounded numbers, booleans, or null. They are stored in the local SQLite database. Macro output receipts are also stored for replay protection, for up to 24 hours, and can contain values shown in a private reply. Ephemeral Discord visibility does not encrypt that local database; people administering its files can inspect them. Rule values are deliberately shared with callers; use member scope for member-specific state.

Each scope/subject can hold 20 keys. Each macro can hold 500 variable rows in total, and each guild can hold 2000. Updates to existing keys remain permitted at the limit. Removing a macro clears all its member and rule values. A guild can author at most 50 macros.

## Bounds, persistence, and replay

Macro JSON is at most 6000 characters. Literal expression text is at most 1000 characters. A macro has at most 30 steps across all branches, four nested conditional levels, 200 syntax nodes, and eight expression nesting levels. Runtime evaluation allows 250 operations, including token substitutions. Output may contain at most 2000 characters. Exceeding any bound fails the run and rolls back all variable changes. The engine does not truncate a successful result or partially commit a failed run.

Variables, cooldowns, and invocation receipts persist across restart. Evaluation and all writes run in one synchronous SQLite transaction. Successful runs atomically commit the variable changes, cooldown, and original output receipt before replying to Discord. Repeating the same Discord interaction ID for the same macro/member returns that original output, including the same random choice, without incrementing counters or charging another cooldown. A different member or macro cannot reuse its receipt. Invocations older than 15 minutes are rejected rather than rerun.

If Discord reply delivery fails after the commit, the state change remains committed. A delivery retry using the same valid interaction ID returns the receipt. Issuing a new slash command is a new invocation and may update counters again. The engine does not replay pending jobs or make background calls. It bounds each guild to 10000 successful invocation receipts per rolling 24 hours and 5000 live cooldown records. The normal feature tick removes expired receipts and cooldowns.

## Integration and verification

Register `require('./macros')` as a feature in `src/catalog.js`. Exports are `commands`, `init(db)`, and `tick(client, context, now)`. Existing slash routing and the normal feature tick supply all required hooks; no gateway event, dependency, component handler, or core modification is required.

Tests use mocked Discord members/interactions and real SQLite, including scope privacy, permission revocation, restart/replay, random-choice replay, atomic rollback, output and storage bounds, stale revisions, and mention suppression. Live Discord reply delivery and permission checks remain deployment verification.
