# Effect UI Todo App

A complete, browser-only todo app written in a single TypeScript file with [Effect](https://effect.website) v4 and [Effect UI](https://ui.effect.website/). It persists data locally with PGlite (Postgres compiled to WebAssembly) stored in IndexedDB, uses typed hash routing, and models every expected failure as a typed domain error.

The whole app lives in one file on purpose: I'm still working out how to split an Effect UI project into modules, so for now everything stays together, with `// MARK:` comments separating the sections.

The project is meant as a reference for how the pieces of an Effect UI app fit together: schemas, services, layers, queries, commands, components, subscriptions and routing.

**Live demo:** https://koritsu-nezumi.github.io/ui-todo/

## Features

- **Local persistence.** Todos live in a PGlite database stored in IndexedDB (`idb://effect-ui-todo-app`), so they survive reloads without any backend. Migrations run on start-up.
- **Typed hash routing.** Routes are declared once and used for matching, link generation and navigation. Unknown URLs, and URLs with a malformed todo id, redirect to `/errors/not-found`.
- **Queries and commands.** Reads go through cached queries; writes go through commands that invalidate the queries they affect, so lists refresh on their own.
- **Autosave.** The detail page saves edits 600 ms after the user stops typing, with a "Saving…" / "All changes saved" status.
- **Form validation.** The todo text is validated on change with the same schema the domain uses, and server-side conflicts (a duplicate todo) are shown inline next to the field.
- **Explicit error handling.** Domain errors are shown to the user where they happened. Defects are turned into a typed `UnexpectedError` and answered with a redirect to `/errors/internal`.
- **Accessible markup.** Labels, `aria-*` attributes, `role="alert"` and `role="status"` regions, and a native `<dialog>` for delete confirmation.
- **Styling.** [daisyUI](https://daisyui.com) components on top of Tailwind CSS.

## Tech stack

| Concern         | Library                                   |
| --------------- | ----------------------------------------- |
| Core runtime    | `effect` v4 (`Effect`, `Layer`, `Schema`) |
| UI framework    | `effect/ui`, `effect/ui/html`             |
| SQL abstraction | `effect/sql`                              |
| Database        | `@effect/sql-pglite` (PGlite)             |
| Id encoding     | `@scure/base` (base58)                    |
| Styling         | Tailwind CSS + daisyUI                    |

## Getting started

### Prerequisites

- [Bun](https://bun.sh)
- A bundler that can serve a browser app, such as Vite
- Tailwind CSS with the daisyUI plugin configured
- A browser that allows site data (IndexedDB is required)

### Installation

To run this repository locally:

```bash
bun install
bun run dev
```

To add the dependencies to your own project:

```bash
bun add effect @effect/sql-pglite @scure/base
bun add -d tailwindcss daisyui
```

Make sure the installed versions of `effect` and `@effect/sql-pglite` match, since both track Effect v4.

### Mounting the app

The module exports `launchApp`, which mounts the app into a DOM element and returns a fiber. Interrupt the fiber to stop the app.

```ts
import { launchApp } from "./app";

launchApp(document.getElementById("root")!);
```

A minimal `index.html`:

```html
<!doctype html>
<html lang="en" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="stylesheet" href="/src/styles.css" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
```

If the database can't be opened (for example, when IndexedDB is blocked), the app replaces the container with a plain error message instead of crashing.

## Routes

| Path                | Page                                              |
| ------------------- | ------------------------------------------------- |
| `/`                 | Home                                              |
| `/todos`            | The todo list, with a form to add a todo          |
| `/todos/:id`        | One todo, with autosave, a done toggle and delete |
| `/errors/not-found` | Route not found                                   |
| `/errors/internal`  | Internal error                                    |

Routes are hash-based, so `/todos` is served at `#/todos`. The `:id` segment is the todo id encoded in base58, which is short, URL-safe and double-click safe.

## Data model

A todo has the following shape:

| Field       | Type           | Notes                                        |
| ----------- | -------------- | -------------------------------------------- |
| `id`        | `TodoId`       | 8 random bytes, shown as 10–11 base58 chars  |
| `value`     | `TodoValue`    | 1–32 characters, not only whitespace, unique |
| `done`      | `boolean`      |                                              |
| `createdAt` | `Date`         |                                              |
| `updatedAt` | `Option<Date>` | `None` until the todo is edited              |

Every field is a branded schema, so a plain `string` or `Uint8Array` can't be passed where a validated value is expected.

The same domain type has two codecs:

- **Human codec** (`TodoIdSchemaHumanCodec`): converts ids to and from base58 for URLs and component keys.
- **PGlite codec** (`TodoSchemaPgliteCodec`): maps camelCase fields to snake_case columns and `Option` to `NULL`.

### Database schema

The first migration creates the `TODO` table with a primary key on `id` (`TODO_PK`) and a unique constraint on `value` (`TODO_UQ01`). The second migration inserts a placeholder todo so the list isn't empty on first launch.

## Architecture

The file is split into sections marked with `// MARK:` comments, read from the bottom of the stack to the top.

1. **Domain schemas.** Branded types for ids, values and todos, plus helpers for random ids and the current time read from `Clock`.
2. **Codecs.** The human and PGlite codecs described above.
3. **Domain errors.** `TodoValueAlreadyRegisteredError`, `TodoIdAlreadyRegisteredError`, `TodoNotFoundError` and `UnexpectedError`, all defined with `Schema.TaggedError`.
4. **DbOp services.** One `Context.Service` per database operation (insert, select all, select by id, set done, set value, delete). Each declares its domain errors in its type.
5. **DbOp layers.** PGlite implementations of those services. Unique-constraint violations are mapped to domain errors by constraint name; any other SQL failure becomes a defect.
6. **Routes.** `AppRoute` declares every page and the redirect for unknown URLs. `AppNavigation` derives `push` and `replace` commands from it.
7. **UI boundary.** `orUnexpected` converts defects into a logged, typed `UnexpectedError`.
8. **Queries and commands.** `GetAllTodosUiQuery` and `GetTodoByIdUiQuery` are tagged so that commands such as `PostTodoUiCommand`, `SaveTodoValueUiCommand`, `SetTodoDoneUiCommand` and `DeleteTodoUiCommand` can invalidate them.
9. **Components.** `TodoListPage`, `TodoCard` and `TodoDetailPage` are stateful components following a model / message / update / view pattern. Static pages are plain functions of `h`.
10. **App.** The root component keeps the current route in its model, updates it through a router subscription, and renders the matching page.

### Error handling strategy

Failures fall into two groups, and each is handled differently:

- **Domain errors** are things the user can act on: a duplicate todo text, a todo deleted in another tab, or (very rarely) an id collision. Commands translate them into messages, and the component shows them inline or as a dismissable alert.
- **Defects** are bugs, failed queries or broken invariants. They are caught at the UI boundary, logged, wrapped in `UnexpectedError`, and the user is redirected to the internal error page.

### Notable design decisions

- **Delete doesn't invalidate the single-todo query.** Otherwise the query would refetch, report "not found" and replace the page before the app navigates back to the list.
- **The single-todo query has a stale time of 0,** so a deleted todo is never served from the cache.
- **The todo is passed to `TodoCard` as a prop.** The query stays the single source of truth, and the component model only holds the user's draft.
- **Components are keyed by todo id,** so navigating between todos gives each one a fresh draft.
- **Autosave is a subscription,** active only while there is a valid, unsaved edit. Because the subscription restarts whenever the draft changes, it debounces typing for free.
- **The database is provided at mount time,** not with `Component.provide`, because opening the database can fail and `Component.provide` only accepts infallible layers.

## Testing

`makeTodoDbLayer` builds the database layer for any PGlite data directory. Pass `"memory://"` to get a fresh, migrated, in-memory database per test. The layer also exposes `SqlClient`, so tests can inspect the same database:

```ts
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { makeTodoDbLayer } from "./app";

const program = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT "value" FROM "TODO";`;
  return rows;
});

const rows = await Effect.runPromise(
  program.pipe(Effect.provide(makeTodoDbLayer("memory://"))),
);

// rows contains the placeholder todo inserted by the migrations
```

`AppRoute` and `App` are exported as well, so routing and components can be tested independently of the real database.

## Known caveats

- Data is stored per browser and per origin. Clearing site data deletes all todos.
- There is no sync between devices.
