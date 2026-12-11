/**
 * A complete todo app built with Effect UI, in a single file.
 *
 * - **Persistence:** PGlite stored in IndexedDB (`idb://`), migrated on start-up.
 * - **Routing:** typed hash routes. Unknown URLs redirect to `/errors/not-found`.
 * - **Data:** queries for reads and commands for writes. Domain errors are shown
 *   to the user next to the thing that caused them.
 * - **Defects:** converted into a typed `UnexpectedError` at the UI boundary, and
 *   answered with a redirect to `/errors/internal`.
 * - **Styling:** daisyUI classes (https://daisyui.com), which need Tailwind CSS.
 *
 * Routes:
 *
 * | Path                | Page                                              |
 * | ------------------- | ------------------------------------------------- |
 * | `/`                 | Home                                              |
 * | `/todos`            | The todo list, with a form to add a todo          |
 * | `/todos/:id`        | One todo, with autosave, a done toggle and delete |
 * | `/errors/not-found` | Route not found                                   |
 * | `/errors/internal`  | Internal error                                    |
 */
import { PgliteClient, PgliteMigrator } from "@effect/sql-pglite";
import { base58 } from "@scure/base";
import {
  Clock,
  Context,
  Effect,
  Layer,
  Option,
  Schema,
  SchemaTransformation,
  Stream,
} from "effect";
import { AsyncResult } from "effect/reactivity";
import { SqlClient, type SqlError } from "effect/sql";
import {
  Command,
  Component,
  Head,
  Query,
  Route,
  Router,
  Subscription,
  UiSchema,
  Validation,
} from "effect/ui";
import { BrowserHost, BrowserRouter, Html } from "effect/ui/html";

// MARK: DOMAIN SCHEMAS

/** Number of random bytes in a todo id. Base58 prints them in 10 to 11 characters. */
const TODO_ID_BYTES = 8;

/** Name of the PGlite database in IndexedDB. */
const TODO_DATABASE_NAME = "effect-ui-todo-app";

/** How long the user must stop typing before a todo edit is saved. */
const AUTOSAVE_DELAY = "600 millis";

const isExactLength = (target: number) =>
  Schema.isBetweenLength(target, target);

/** Accepts only strings that `base58.decode` can decode. */
const isBase58 = Schema.makeFilter<string>(
  (input) => {
    // To know if a string is a valid base58 encoded string we attempt to decode it.
    try {
      base58.decode(input);
      return true;
    } catch {
      return false;
    }
  },
  { expected: "a valid base58 encoded string" },
);

const getDateFromClock = Effect.map(
  Clock.currentTimeMillis,
  (millis) => new Date(millis),
);

/** The id of a todo: {@link TODO_ID_BYTES} random bytes. */
type TodoIdSchema = typeof TodoIdSchema.Type;
const TodoIdSchema = Schema.Uint8Array.check(isExactLength(TODO_ID_BYTES)).pipe(
  Schema.brand("TodoId"),
);

const generateRandomTodoId = Effect.sync(() =>
  TodoIdSchema.make(crypto.getRandomValues(new Uint8Array(TODO_ID_BYTES))),
);

/** What the user wants to get done: 1 to 32 characters, not only spaces. */
type TodoValueSchema = typeof TodoValueSchema.Type;
const TodoValueSchema = Schema.String.check(
  Schema.isBetweenLength(1, 32, { message: "Use between 1 and 32 characters" }),
  Schema.isPattern(/\S/, { message: "Write something other than spaces" }),
).pipe(Schema.brand("TodoValue"));

/** A todo as the rest of the app sees it. */
type TodoSchema = typeof TodoSchema.Type;
const TodoSchema = Schema.Struct({
  id: TodoIdSchema,
  value: TodoValueSchema,
  done: Schema.Boolean,
  createdAt: Schema.Date,
  updatedAt: Schema.Option(Schema.Date),
}).pipe(Schema.brand("Todo"));

// MARK: HUMAN CODEC

/**
 * A todo id as people read it in a URL: base58, which is double-click safe and
 * friendlier than hex or base64.
 */
const TodoIdSchemaHumanCodec = Schema.String.check(isBase58).pipe(
  Schema.decodeTo(
    TodoIdSchema,
    SchemaTransformation.transform({
      decode: (input) => base58.decode(input) as any,
      encode: (input) => base58.encode(input),
    }),
  ),
);

const encodeTodoIdForHumans = Schema.encodeSync(TodoIdSchemaHumanCodec);

// MARK: PGLITE CODEC

/** A todo as a `TODO` table row. */
const TodoSchemaPgliteCodec = Schema.Struct({
  id: TodoIdSchema,
  value: TodoValueSchema,
  done: Schema.Boolean,
  createdAt: Schema.Date,
  updatedAt: Schema.OptionFromNullOr(Schema.Date),
}).pipe(
  Schema.encodeKeys({ createdAt: "created_at", updatedAt: "updated_at" }),
  Schema.decodeTo(TodoSchema),
);

const decodeTodoRow = Schema.decodeUnknownSync(TodoSchemaPgliteCodec);

// MARK: DOMAIN ERRORS

/** Another todo already has this text (`TODO_UQ01`). */
class TodoValueAlreadyRegisteredError extends Schema.TaggedError<TodoValueAlreadyRegisteredError>()(
  "TodoValueAlreadyRegisteredError",
  { value: TodoValueSchema },
) {}

/** Another todo already has this id (`TODO_PK`). Ids are random, so this is very rare. */
class TodoIdAlreadyRegisteredError extends Schema.TaggedError<TodoIdAlreadyRegisteredError>()(
  "TodoIdAlreadyRegisteredError",
  {},
) {}

/** No todo has this id. */
class TodoNotFoundError extends Schema.TaggedError<TodoNotFoundError>()(
  "TodoNotFoundError",
  {},
) {}

/**
 * A defect (a bug, a failed query, a broken invariant) that reached the UI
 * boundary. It is not for the user to fix, so the app shows the internal
 * error page instead of a message.
 */
class UnexpectedError extends Schema.TaggedError<UnexpectedError>()(
  "UnexpectedError",
  { description: Schema.String },
) {}

// MARK: DBOP SERVICES

class InsertTodoDbOp extends Context.Service<
  InsertTodoDbOp,
  (payload: {
    value: TodoValueSchema;
  }) => Effect.Effect<
    TodoSchema,
    TodoValueAlreadyRegisteredError | TodoIdAlreadyRegisteredError
  >
>()("InsertTodoDbOp") {}

class SelectAllTodosDbOp extends Context.Service<
  SelectAllTodosDbOp,
  Effect.Effect<readonly TodoSchema[]>
>()("SelectAllTodosDbOp") {}

class SelectTodoByIdDbOp extends Context.Service<
  SelectTodoByIdDbOp,
  (payload: {
    id: TodoIdSchema;
  }) => Effect.Effect<TodoSchema, TodoNotFoundError>
>()("SelectTodoByIdDbOp") {}

class SetTodoDoneDbOp extends Context.Service<
  SetTodoDoneDbOp,
  (payload: {
    id: TodoIdSchema;
    done: boolean;
  }) => Effect.Effect<TodoSchema, TodoNotFoundError>
>()("SetTodoDoneDbOp") {}

class SetTodoValueDbOp extends Context.Service<
  SetTodoValueDbOp,
  (payload: {
    id: TodoIdSchema;
    value: TodoValueSchema;
  }) => Effect.Effect<
    TodoSchema,
    TodoNotFoundError | TodoValueAlreadyRegisteredError
  >
>()("SetTodoValueDbOp") {}

class DeleteTodoDbOp extends Context.Service<
  DeleteTodoDbOp,
  (payload: { id: TodoIdSchema }) => Effect.Effect<void, TodoNotFoundError>
>()("DeleteTodoDbOp") {}

// MARK: DBOP LAYERS

/** The violated constraint, when `error` is a unique violation. */
const uniqueViolationConstraintOf = (
  error: SqlError.SqlError,
): string | undefined =>
  error.reason._tag === "UniqueViolation" ? error.reason.constraint : undefined;

// Unexpected SQL failures are not domain errors: they die, and the UI boundary
// turns them into an `UnexpectedError`.

const InsertTodoDbOpPgliteLayer = Layer.effect(
  InsertTodoDbOp,
  Effect.gen(function* () {
    const pgliteClient = yield* PgliteClient.PgliteClient;
    return Effect.fn(function* (payload) {
      const id = yield* generateRandomTodoId;
      const createdAt = yield* getDateFromClock;
      const todo = TodoSchema.make({
        id,
        value: payload.value,
        done: false,
        createdAt,
        updatedAt: Option.none(),
      });
      const todoPglite = Schema.encodeSync(TodoSchemaPgliteCodec)(todo);
      yield* pgliteClient`
        INSERT INTO "TODO"
        ${pgliteClient.insert(todoPglite)};
      `.pipe(
        Effect.catchTag(
          "SqlError",
          (
            error,
          ): Effect.Effect<
            never,
            TodoValueAlreadyRegisteredError | TodoIdAlreadyRegisteredError
          > => {
            switch (uniqueViolationConstraintOf(error)) {
              case "TODO_UQ01":
                return Effect.fail(
                  new TodoValueAlreadyRegisteredError({ value: payload.value }),
                );
              case "TODO_PK":
                return Effect.fail(new TodoIdAlreadyRegisteredError());
              default:
                return Effect.die(error);
            }
          },
        ),
      );
      return todo;
    });
  }),
);

const SelectAllTodosDbOpPgliteLayer = Layer.effect(
  SelectAllTodosDbOp,
  Effect.gen(function* () {
    const pgliteClient = yield* PgliteClient.PgliteClient;
    return Effect.gen(function* () {
      const rows = yield* pgliteClient`
        SELECT * FROM "TODO"
        ORDER BY "created_at" ASC, "id" ASC;
      `.pipe(Effect.orDie);
      return rows.map((row) => decodeTodoRow(row));
    });
  }),
);

const SelectTodoByIdDbOpPgliteLayer = Layer.effect(
  SelectTodoByIdDbOp,
  Effect.gen(function* () {
    const pgliteClient = yield* PgliteClient.PgliteClient;
    return Effect.fn(function* (payload) {
      const rows = yield* pgliteClient`
        SELECT * FROM "TODO"
        WHERE "id" = ${payload.id}
        LIMIT 1;
      `.pipe(Effect.orDie);
      const row = rows[0];
      if (row === undefined) {
        return yield* new TodoNotFoundError();
      }
      return decodeTodoRow(row);
    });
  }),
);

const SetTodoDoneDbOpPgliteLayer = Layer.effect(
  SetTodoDoneDbOp,
  Effect.gen(function* () {
    const pgliteClient = yield* PgliteClient.PgliteClient;
    return Effect.fn(function* (payload) {
      const updatedAt = yield* getDateFromClock;
      const rows = yield* pgliteClient`
        UPDATE "TODO"
        SET "done" = ${payload.done}, "updated_at" = ${updatedAt}
        WHERE "id" = ${payload.id}
        RETURNING *;
      `.pipe(Effect.orDie);
      const row = rows[0];
      if (row === undefined) {
        return yield* new TodoNotFoundError();
      }
      return decodeTodoRow(row);
    });
  }),
);

const SetTodoValueDbOpPgliteLayer = Layer.effect(
  SetTodoValueDbOp,
  Effect.gen(function* () {
    const pgliteClient = yield* PgliteClient.PgliteClient;
    return Effect.fn(function* (payload) {
      const updatedAt = yield* getDateFromClock;
      const rows = yield* pgliteClient`
        UPDATE "TODO"
        SET "value" = ${payload.value}, "updated_at" = ${updatedAt}
        WHERE "id" = ${payload.id}
        RETURNING *;
      `.pipe(
        Effect.catchTag("SqlError", (error) =>
          uniqueViolationConstraintOf(error) === "TODO_UQ01"
            ? Effect.fail(
                new TodoValueAlreadyRegisteredError({ value: payload.value }),
              )
            : Effect.die(error),
        ),
      );
      const row = rows[0];
      if (row === undefined) {
        return yield* new TodoNotFoundError();
      }
      return decodeTodoRow(row);
    });
  }),
);

const DeleteTodoDbOpPgliteLayer = Layer.effect(
  DeleteTodoDbOp,
  Effect.gen(function* () {
    const pgliteClient = yield* PgliteClient.PgliteClient;
    return Effect.fn(function* (payload) {
      const rows = yield* pgliteClient`
        DELETE FROM "TODO"
        WHERE "id" = ${payload.id}
        RETURNING "id";
      `.pipe(Effect.orDie);
      if (rows.length === 0) {
        return yield* new TodoNotFoundError();
      }
    });
  }),
);

const DbOpMigratorPgliteLayer = PgliteMigrator.layer({
  loader: PgliteMigrator.fromRecord({
    "0001_CREATE_TABLE_TODO": Effect.gen(function* () {
      // The migrator only accepts migrations that depend on `SqlClient`.
      const sqlClient = yield* SqlClient.SqlClient;
      yield* sqlClient`
        CREATE TABLE "TODO" (
          "id" BYTEA NOT NULL,
          "value" TEXT NOT NULL,
          "done" BOOL NOT NULL,
          "created_at" TIMESTAMPTZ NOT NULL,
          "updated_at" TIMESTAMPTZ,
          CONSTRAINT "TODO_PK" PRIMARY KEY ("id"),
          CONSTRAINT "TODO_UQ01" UNIQUE ("value")
        );
      `;
    }),
    "0002_INSERT_PLACEHOLDER_TODO": Effect.gen(function* () {
      const sqlClient = yield* SqlClient.SqlClient;
      const placeholderTodo = TodoSchema.make({
        id: yield* generateRandomTodoId,
        value: TodoValueSchema.make("Placeholder Example"),
        done: false,
        createdAt: yield* getDateFromClock,
        updatedAt: Option.none(),
      });
      const placeholderTodoPglite = Schema.encodeSync(TodoSchemaPgliteCodec)(
        placeholderTodo,
      );
      yield* sqlClient`
        INSERT INTO "TODO" ${sqlClient.insert(placeholderTodoPglite)};
      `;
    }),
  }),
});

/**
 * The database operations on top of a PGlite database stored at `dataDir`,
 * after running the migrations. Use `"memory://"` in tests.
 *
 * The layer also exposes the `PgliteClient` and `SqlClient` it runs on, so a
 * test can reach the same database.
 */
export const makeTodoDbLayer = (dataDir: string) =>
  Layer.mergeAll(
    InsertTodoDbOpPgliteLayer,
    SelectAllTodosDbOpPgliteLayer,
    SelectTodoByIdDbOpPgliteLayer,
    SetTodoDoneDbOpPgliteLayer,
    SetTodoValueDbOpPgliteLayer,
    DeleteTodoDbOpPgliteLayer,
    DbOpMigratorPgliteLayer,
  ).pipe(Layer.provideMerge(PgliteClient.layer({ dataDir })));

/** The database of the real app: PGlite persisted in IndexedDB. */
const TodoDbLayer = makeTodoDbLayer(`idb://${TODO_DATABASE_NAME}`);

// MARK: ROUTES

/** Every page of the app. Unknown URLs are redirected to `NotFound`. */
export const AppRoute = Route.union(
  {
    Home: Route.make("/"),
    TodoList: Route.make("/todos"),
    // A malformed id fails to decode, so the URL falls through to the redirect.
    TodoDetail: Route.make("/todos/:id", {
      params: { id: TodoIdSchemaHumanCodec },
    }),
    NotFound: Route.make("/errors/not-found"),
    InternalError: Route.make("/errors/internal"),
  },
  Route.redirect("/*", () => ({
    _tag: "NotFound",
    params: {},
    search: {},
  })),
);

/** `push` and `replace` Commands for every route. */
const AppNavigation = Router.navigable(AppRoute);

// MARK: UI BOUNDARY

/** Turns any defect raised by `effect` into a typed {@link UnexpectedError}. */
const orUnexpected = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | UnexpectedError, R> =>
  effect.pipe(
    Effect.catchDefect((defect) =>
      Effect.logError("Unexpected defect", defect).pipe(
        Effect.andThen(
          Effect.fail(new UnexpectedError({ description: String(defect) })),
        ),
      ),
    ),
  );

/** `true` when a query result failed with an {@link UnexpectedError}. */
const hasUnexpectedError = (
  result: AsyncResult.AsyncResult<unknown, UnexpectedError | TodoNotFoundError>,
): boolean =>
  AsyncResult.builder(result)
    .onErrorTag("UnexpectedError", () => true)
    .orElse(() => false);

// MARK: UI QUERIES

/** Tags a query can carry so that a command can refresh it. */
const TodoListTag = Query.Tag("todo-list");
const TodoTag = Query.Tag("todo");

class GetAllTodosUiQuery extends Query.Service<GetAllTodosUiQuery>()(
  "todos/GetAllTodosUiQuery",
  {
    staleTime: { seconds: 30 },
    error: UnexpectedError,
    success: Schema.Array(TodoSchema),
    tags: [TodoListTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const selectAllTodos = yield* SelectAllTodosDbOp;
      return () => orUnexpected(selectAllTodos);
    }),
  );
}

class GetTodoByIdUiQuery extends Query.Service<GetTodoByIdUiQuery>()(
  "todos/GetTodoByIdUiQuery",
  {
    args: { id: TodoIdSchema },
    // Always refetch on mount, so a deleted todo is never served as fresh.
    staleTime: 0,
    error: Schema.Union([TodoNotFoundError, UnexpectedError]),
    success: TodoSchema,
    tags: [TodoTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const selectTodoById = yield* SelectTodoByIdDbOp;
      return ({ id }) => orUnexpected(selectTodoById({ id }));
    }),
  );
}

// MARK: UI COMMANDS SHARED BY SEVERAL COMPONENTS

/**
 * Marks a todo as done or not done. The list and the detail page both use it,
 * so it returns a domain result and each caller maps it with `Command.match`.
 */
class SetTodoDoneUiCommand extends Command.Service<SetTodoDoneUiCommand>()(
  "todos/SetTodoDoneUiCommand",
  {
    args: { id: TodoIdSchema, done: Schema.Boolean },
    error: Schema.Union([TodoNotFoundError, UnexpectedError]),
    success: TodoSchema,
    invalidates: () => [TodoListTag, TodoTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const setTodoDone = yield* SetTodoDoneDbOp;
      return ({ id, done }) => orUnexpected(setTodoDone({ id, done }));
    }),
  );
}

// MARK: SHARED VALIDATION

const schemaRule = <A>(schema: Schema.Codec<A, string>) =>
  Validation.Rule.fromSchema(schema, (value) => {
    // The message is the one the schema's own check reports.
    try {
      Schema.decodeUnknownSync(schema)(value);
      return "Invalid value";
    } catch (error) {
      return error instanceof Error ? error.message : "Invalid value";
    }
  });

/** The text field of a todo, used by the "add" form and the detail page. */
const TodoValueValidation = Validation.make(
  {
    value: {
      required: "Write what needs doing",
      rules: [schemaRule(TodoValueSchema)],
    },
  },
  { mode: "onChange" },
);

const parseTodoValue = Schema.decodeUnknownOption(TodoValueSchema);

const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

// MARK: TODO LIST PAGE

const TodoListPageMessage = UiSchema.TaggedEnum({
  ChangedNewTodoInput: { value: Schema.String },
  SubmittedNewTodoForm: {},
  ToggledTodoDone: { id: TodoIdSchema, done: Schema.Boolean },
  DismissedAlert: {},
  SucceededPostTodo: {},
  FailedPostTodoBecauseValueIsTaken: { value: TodoValueSchema },
  FailedPostTodoBecauseIdIsTaken: {},
  SucceededSetTodoDone: {},
  FailedBecauseTodoIsGone: {},
  EncounteredUnexpectedError: {},
});

/** Adds a todo. The list refreshes because the command invalidates its query. */
class PostTodoUiCommand extends Command.Service<PostTodoUiCommand>()(
  "todos/PostTodoUiCommand",
  {
    args: { value: TodoValueSchema },
    success: TodoListPageMessage,
    invalidates: () => [TodoListTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const insertTodo = yield* InsertTodoDbOp;
      return ({ value }) =>
        orUnexpected(insertTodo({ value })).pipe(
          Effect.match({
            onSuccess: () => TodoListPageMessage.SucceededPostTodo(),
            onFailure: (error) => {
              switch (error._tag) {
                case "TodoValueAlreadyRegisteredError":
                  return TodoListPageMessage.FailedPostTodoBecauseValueIsTaken({
                    value,
                  });
                case "TodoIdAlreadyRegisteredError":
                  return TodoListPageMessage.FailedPostTodoBecauseIdIsTaken();
                case "UnexpectedError":
                  return TodoListPageMessage.EncounteredUnexpectedError();
              }
            },
          }),
        );
    }),
  );
}

const todoListPageAlertText = {
  TodoIsGone: "That todo no longer exists. The list has been refreshed.",
  IdIsTaken:
    "We couldn't create a unique id for your todo. Add it again to retry.",
} as const;

const TodoListPageNoDeps = Html.component({
  name: "TodoListPage",
  model: Schema.Struct({
    newTodo: TodoValueValidation.State,
    alert: Schema.NullOr(Schema.Literals(["TodoIsGone", "IdIsTaken"])),
  }),
  message: TodoListPageMessage,
  queries: {
    todos: {
      query: GetAllTodosUiQuery,
      args: () => ({}),
      onChange: (result) =>
        hasUnexpectedError(result)
          ? TodoListPageMessage.EncounteredUnexpectedError()
          : undefined,
    },
  },
}).make({
  init: () => ({
    newTodo: TodoValueValidation.init({ value: "" }),
    alert: null,
  }),
  update: {
    ChangedNewTodoInput: ($, { value }) =>
      $.evolve({
        newTodo: TodoValueValidation.change($.model.newTodo, "value", value),
      }),
    SubmittedNewTodoForm: ($) => {
      const newTodo = TodoValueValidation.submit($.model.newTodo);
      const parsed = Option.flatMap(
        TodoValueValidation.validate(newTodo).value,
        ({ value }) => parseTodoValue(value),
      );
      return Option.match(parsed, {
        onNone: () => $.evolve({ newTodo }),
        onSome: (value) =>
          $.evolve({ newTodo, alert: null }).run(
            PostTodoUiCommand.make({ value }),
          ),
      });
    },
    ToggledTodoDone: ($, { id, done }) =>
      $.run(
        SetTodoDoneUiCommand.make({ id, done }).pipe(
          Command.match({
            onSuccess: () => TodoListPageMessage.SucceededSetTodoDone(),
            onFailure: (error) =>
              error._tag === "TodoNotFoundError"
                ? TodoListPageMessage.FailedBecauseTodoIsGone()
                : TodoListPageMessage.EncounteredUnexpectedError(),
          }),
        ),
      ),
    DismissedAlert: ($) => $.evolve({ alert: null }),
    SucceededPostTodo: ($) =>
      $.evolve({ newTodo: TodoValueValidation.init({ value: "" }) }),
    FailedPostTodoBecauseValueIsTaken: ($, { value }) =>
      $.evolve({
        newTodo: TodoValueValidation.reject($.model.newTodo, {
          value: [`You already have a todo called "${value}"`],
        }),
      }),
    FailedPostTodoBecauseIdIsTaken: ($) => $.evolve({ alert: "IdIsTaken" }),
    SucceededSetTodoDone: ($) => $.model,
    FailedBecauseTodoIsGone: ($) => $.evolve({ alert: "TodoIsGone" }),
    EncounteredUnexpectedError: ($) =>
      $.run(AppNavigation.InternalError.replace().pipe(Command.asNoop)),
  },
  head: () => [Head.title("My todos")],
  view: (h, model) => {
    const newTodoField = TodoValueValidation.validate(model.newTodo).fields
      .value;
    const newTodoInputId = h.id("new-todo");
    return h.section.class("flex flex-col gap-6").children(
      h.h1.class("text-3xl font-bold").children("My todos"),
      model.alert !== null &&
        h.div
          .class("alert alert-warning")
          .attr("role", "alert")
          .children(
            h.span.children(todoListPageAlertText[model.alert]),
            h.button
              .class("btn btn-sm btn-ghost")
              .attr("type", "button")
              .on("click", TodoListPageMessage.DismissedAlert())
              .children("Dismiss"),
          ),
      AsyncResult.builder(h.queries.todos)
        .onInitial(() =>
          h.div
            .class("flex justify-center p-8")
            .children(
              h.span
                .class("loading loading-spinner loading-lg")
                .attr("role", "status")
                .attr("aria-label", "Loading your todos"),
            ),
        )
        .onSuccess((todos) =>
          todos.length === 0
            ? h.div
                .class("rounded-box bg-base-100 p-8 text-center shadow-sm")
                .children(
                  h.p.class("font-medium").children("No todos yet"),
                  h.p
                    .class("text-base-content/70")
                    .children("Add your first one below."),
                )
            : h.ul.class("list rounded-box bg-base-100 shadow-sm").children(
                todos.map((todo) =>
                  h.li
                    .key(encodeTodoIdForHumans(todo.id))
                    .class("list-row items-center")
                    .children(
                      h.input
                        .class("checkbox checkbox-primary")
                        .attr("type", "checkbox")
                        .attr(
                          "aria-label",
                          `Mark "${todo.value}" as ${todo.done ? "not done" : "done"}`,
                        )
                        .checked(todo.done)
                        .on("change", ({ checked }) =>
                          TodoListPageMessage.ToggledTodoDone({
                            id: todo.id,
                            done: checked,
                          }),
                        ),
                      h.a
                        .class(
                          todo.done
                            ? "list-col-grow link link-hover line-through opacity-60"
                            : "list-col-grow link link-hover",
                        )
                        .attr(
                          "href",
                          AppRoute.TodoDetail.href({
                            params: { id: todo.id },
                          }),
                        )
                        .children(todo.value),
                    ),
                ),
              ),
        )
        .onErrorTag("UnexpectedError", () =>
          h.p
            .class("p-8 text-center")
            .children("Taking you to the error page…"),
        )
        .render(),
      h.form
        .class("flex flex-col gap-2")
        .on("submit", TodoListPageMessage.SubmittedNewTodoForm())
        .children(
          h.label
            .class("text-sm font-medium")
            .attr("for", newTodoInputId)
            .children("New todo"),
          h.div.class("join w-full").children(
            h.input
              .class(
                newTodoField._tag === "Invalid"
                  ? "input input-error join-item w-full"
                  : "input join-item w-full",
              )
              .attr("id", newTodoInputId)
              .attr("type", "text")
              .attr("placeholder", "What needs doing?")
              .attr("autocomplete", "off")
              .attr("aria-invalid", `${newTodoField._tag === "Invalid"}`)
              .value(newTodoField.value)
              .on("input", ({ value }) =>
                TodoListPageMessage.ChangedNewTodoInput({ value }),
              ),
            h.button
              .class("btn btn-primary join-item")
              .attr("type", "submit")
              .disabled(h.isRunning(PostTodoUiCommand))
              .children("Add todo"),
          ),
          newTodoField._tag === "Invalid" &&
            h.p
              .class("text-sm text-error")
              .attr("role", "alert")
              .children(newTodoField.errors[0]),
        ),
    );
  },
});

const TodoListPage = TodoListPageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      GetAllTodosUiQuery.layer,
      PostTodoUiCommand.layer,
      SetTodoDoneUiCommand.layer,
    ),
  ),
);

// MARK: TODO CARD

const TodoCardMessage = UiSchema.TaggedEnum({
  ChangedValueInput: { value: Schema.String },
  ElapsedAutosaveDelay: { value: TodoValueSchema },
  ToggledDone: { done: Schema.Boolean },
  ClickedDelete: {},
  CancelledDelete: {},
  ConfirmedDelete: {},
  SucceededSaveTodoValue: {},
  FailedSaveTodoValueBecauseValueIsTaken: { value: TodoValueSchema },
  SucceededSetTodoDone: {},
  SucceededDeleteTodo: {},
  FailedBecauseTodoIsGone: {},
  EncounteredUnexpectedError: {},
});

/** Saves the new text of a todo. It runs once the user pauses typing. */
class SaveTodoValueUiCommand extends Command.Service<SaveTodoValueUiCommand>()(
  "todos/SaveTodoValueUiCommand",
  {
    args: { id: TodoIdSchema, value: TodoValueSchema },
    success: TodoCardMessage,
    invalidates: () => [TodoListTag, TodoTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const setTodoValue = yield* SetTodoValueDbOp;
      return ({ id, value }) =>
        orUnexpected(setTodoValue({ id, value })).pipe(
          Effect.match({
            onSuccess: () => TodoCardMessage.SucceededSaveTodoValue(),
            onFailure: (error) => {
              switch (error._tag) {
                case "TodoValueAlreadyRegisteredError":
                  return TodoCardMessage.FailedSaveTodoValueBecauseValueIsTaken(
                    { value },
                  );
                case "TodoNotFoundError":
                  return TodoCardMessage.FailedBecauseTodoIsGone();
                case "UnexpectedError":
                  return TodoCardMessage.EncounteredUnexpectedError();
              }
            },
          }),
        );
    }),
  );
}

/**
 * Deletes a todo. It leaves the single-todo query alone: that query would
 * report "not found" and replace the page before the app navigates away.
 */
class DeleteTodoUiCommand extends Command.Service<DeleteTodoUiCommand>()(
  "todos/DeleteTodoUiCommand",
  {
    args: { id: TodoIdSchema },
    success: TodoCardMessage,
    invalidates: () => [TodoListTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const deleteTodo = yield* DeleteTodoDbOp;
      return ({ id }) =>
        orUnexpected(deleteTodo({ id })).pipe(
          Effect.match({
            onSuccess: () => TodoCardMessage.SucceededDeleteTodo(),
            onFailure: (error) =>
              error._tag === "TodoNotFoundError"
                ? TodoCardMessage.FailedBecauseTodoIsGone()
                : TodoCardMessage.EncounteredUnexpectedError(),
          }),
        );
    }),
  );
}

/**
 * The form of one todo: autosaved text, a done toggle, metadata and delete.
 *
 * The todo comes in as a prop, so the query stays the single source of truth.
 * The Model only holds what the user is typing.
 */
const TodoCardNoDeps = Html.component({
  name: "TodoCard",
  props: Schema.Struct({ todo: TodoSchema }),
  model: Schema.Struct({
    value: TodoValueValidation.State,
    confirmingDelete: Schema.Boolean,
    todoIsGone: Schema.Boolean,
  }),
  message: TodoCardMessage,
}).make({
  init: ($) => ({
    value: TodoValueValidation.init({ value: $.props.todo.value }),
    confirmingDelete: false,
    todoIsGone: false,
  }),
  update: {
    ChangedValueInput: ($, { value }) =>
      $.evolve({
        value: TodoValueValidation.change($.model.value, "value", value),
      }),
    ElapsedAutosaveDelay: ($, { value }) =>
      value === $.props.todo.value
        ? $.model
        : $.run(SaveTodoValueUiCommand.make({ id: $.props.todo.id, value })),
    ToggledDone: ($, { done }) =>
      $.run(
        SetTodoDoneUiCommand.make({ id: $.props.todo.id, done }).pipe(
          Command.match({
            onSuccess: () => TodoCardMessage.SucceededSetTodoDone(),
            onFailure: (error) =>
              error._tag === "TodoNotFoundError"
                ? TodoCardMessage.FailedBecauseTodoIsGone()
                : TodoCardMessage.EncounteredUnexpectedError(),
          }),
        ),
      ),
    ClickedDelete: ($) => $.evolve({ confirmingDelete: true }),
    CancelledDelete: ($) => $.evolve({ confirmingDelete: false }),
    ConfirmedDelete: ($) =>
      $.evolve({ confirmingDelete: false }).run(
        DeleteTodoUiCommand.make({ id: $.props.todo.id }),
      ),
    SucceededSaveTodoValue: ($) => $.model,
    FailedSaveTodoValueBecauseValueIsTaken: ($, { value }) =>
      $.evolve({
        value: TodoValueValidation.reject($.model.value, {
          value: [`You already have a todo called "${value}"`],
        }),
      }),
    SucceededSetTodoDone: ($) => $.model,
    SucceededDeleteTodo: ($) =>
      $.run(AppNavigation.TodoList.replace().pipe(Command.asNoop)),
    FailedBecauseTodoIsGone: ($) =>
      $.evolve({ todoIsGone: true, confirmingDelete: false }),
    EncounteredUnexpectedError: ($) =>
      $.run(AppNavigation.InternalError.replace().pipe(Command.asNoop)),
  },
  // Autosave is "while there is an unsaved, valid edit, wait, then save". The
  // timer restarts whenever the text changes, which debounces typing.
  subscriptions: ($) => {
    const draft = parseTodoValue(
      TodoValueValidation.validate($.model.value).fields.value.value,
    );
    return [
      Option.isSome(draft) &&
        draft.value !== $.props.todo.value &&
        Subscription.make("autosave", draft.value, (value) =>
          Stream.fromEffect(
            Effect.sleep(AUTOSAVE_DELAY).pipe(
              Effect.as(TodoCardMessage.ElapsedAutosaveDelay({ value })),
            ),
          ),
        ),
    ];
  },
  view: (h, model) => {
    const { todo } = h.props;
    const valueField = TodoValueValidation.validate(model.value).fields.value;
    const draft = parseTodoValue(valueField.value);
    const hasUnsavedEdit = Option.isSome(draft) && draft.value !== todo.value;
    const isSaving = hasUnsavedEdit || h.isRunning(SaveTodoValueUiCommand);
    const valueInputId = h.id("todo-value");
    const deleteTitleId = h.id("delete-title");
    return h.div.class("card bg-base-100 shadow-sm").children(
      h.div.class("card-body gap-5").children(
        h.div
          .class("flex items-center justify-between gap-2")
          .children(
            h.h1.class("card-title").children("Todo details"),
            h.a
              .class("btn btn-ghost btn-sm")
              .attr("href", AppRoute.TodoList.href())
              .children("Back to my todos"),
          ),
        model.todoIsGone &&
          h.div
            .class("alert alert-warning")
            .attr("role", "alert")
            .children(
              h.span.children(
                "This todo was deleted somewhere else, so your changes can't be saved.",
              ),
            ),
        h.div.class("flex flex-col gap-2").children(
          h.label
            .class("text-sm font-medium")
            .attr("for", valueInputId)
            .children("What needs doing?"),
          h.input
            .class(
              valueField._tag === "Invalid"
                ? "input input-error w-full"
                : "input w-full",
            )
            .attr("id", valueInputId)
            .attr("type", "text")
            .attr("autocomplete", "off")
            .attr("aria-invalid", `${valueField._tag === "Invalid"}`)
            .value(valueField.value)
            .on("input", ({ value }) =>
              TodoCardMessage.ChangedValueInput({ value }),
            ),
          valueField._tag === "Invalid"
            ? h.p
                .class("text-sm text-error")
                .attr("role", "alert")
                .children(valueField.errors[0])
            : h.p
                .class("text-sm text-base-content/70")
                .attr("role", "status")
                .children(isSaving ? "Saving…" : "All changes saved"),
        ),
        h.label.class("flex cursor-pointer items-center gap-3").children(
          h.input
            .class("checkbox checkbox-primary")
            .attr("type", "checkbox")
            .checked(todo.done)
            .on("change", ({ checked }) =>
              TodoCardMessage.ToggledDone({ done: checked }),
            ),
          h.span.children("Done"),
        ),
        h.div.class("text-sm text-base-content/70").children(
          h.p.children(`Created ${dateTimeFormat.format(todo.createdAt)}`),
          h.p.children(
            Option.match(todo.updatedAt, {
              onNone: () => "Not edited yet",
              onSome: (updatedAt) =>
                `Last edited ${dateTimeFormat.format(updatedAt)}`,
            }),
          ),
        ),
        h.div
          .class("card-actions justify-end")
          .children(
            h.button
              .class("btn btn-outline btn-error")
              .attr("type", "button")
              .on("click", TodoCardMessage.ClickedDelete())
              .children("Delete todo"),
          ),
      ),
      h.dialog
        .class("modal")
        .attr("aria-labelledby", deleteTitleId)
        .modal(model.confirmingDelete)
        .on("cancel", TodoCardMessage.CancelledDelete())
        .children(
          h.div
            .class("modal-box")
            .children(
              h.h2
                .class("text-lg font-bold")
                .attr("id", deleteTitleId)
                .children("Delete this todo?"),
              h.p
                .class("py-4")
                .children(`"${todo.value}" will be removed for good.`),
              h.div
                .class("modal-action")
                .children(
                  h.button
                    .class("btn")
                    .attr("type", "button")
                    .on("click", TodoCardMessage.CancelledDelete())
                    .children("Keep todo"),
                  h.button
                    .class("btn btn-error")
                    .attr("type", "button")
                    .disabled(h.isRunning(DeleteTodoUiCommand))
                    .on("click", TodoCardMessage.ConfirmedDelete())
                    .children("Yes, delete todo"),
                ),
            ),
        ),
    );
  },
});

const TodoCard = TodoCardNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      SaveTodoValueUiCommand.layer,
      DeleteTodoUiCommand.layer,
      SetTodoDoneUiCommand.layer,
    ),
  ),
);

// MARK: TODO DETAIL PAGE

const TodoDetailPageMessage = UiSchema.TaggedEnum({
  EncounteredUnexpectedError: {},
});

/** Loads the todo of the URL and shows its card, or says that it doesn't exist. */
const TodoDetailPageNoDeps = Html.component({
  name: "TodoDetailPage",
  props: Schema.Struct({ id: TodoIdSchema }),
  model: Schema.Struct({}),
  message: TodoDetailPageMessage,
  queries: {
    todo: {
      query: GetTodoByIdUiQuery,
      // Follows the URL: a new id in the props fetches the new todo.
      args: ({ props }) => ({ id: props.id }),
      onChange: (result) =>
        hasUnexpectedError(result)
          ? TodoDetailPageMessage.EncounteredUnexpectedError()
          : undefined,
    },
  },
}).make({
  init: () => ({}),
  update: {
    EncounteredUnexpectedError: ($) =>
      $.run(AppNavigation.InternalError.replace().pipe(Command.asNoop)),
  },
  head: () => [Head.title("Todo details")],
  view: (h) =>
    AsyncResult.builder(h.queries.todo)
      .onInitial(() =>
        h.div
          .class("flex justify-center p-8")
          .children(
            h.span
              .class("loading loading-spinner loading-lg")
              .attr("role", "status")
              .attr("aria-label", "Loading the todo"),
          ),
      )
      // A new key per todo gives each todo its own draft.
      .onSuccess((todo) =>
        TodoCard(h, {
          key: encodeTodoIdForHumans(todo.id),
          props: { todo },
        }),
      )
      .onErrorTag("TodoNotFoundError", () =>
        h.div
          .class("alert alert-warning")
          .attr("role", "alert")
          .children(
            h.span.children(
              "This todo doesn't exist. It may have been deleted.",
            ),
            h.a
              .class("btn btn-sm")
              .attr("href", AppRoute.TodoList.href())
              .children("Back to my todos"),
          ),
      )
      .onErrorTag("UnexpectedError", () =>
        h.p.class("p-8 text-center").children("Taking you to the error page…"),
      )
      .render(),
});

const TodoDetailPage = TodoDetailPageNoDeps.pipe(
  Component.provide(GetTodoByIdUiQuery.layer),
);

// MARK: STATIC PAGES

/** Pages without state or effects are plain functions of `h`. */
const HomePageView = <Msg>(h: Html.H<Msg>) =>
  h.div
    .class("hero rounded-box bg-base-100 py-16 shadow-sm")
    .children(
      h.div
        .class("hero-content text-center")
        .children(
          h.div
            .class("max-w-md")
            .children(
              h.h1.class("text-5xl font-bold").children("Todos"),
              h.p
                .class("py-6")
                .children(
                  "Add what needs doing, tick it off and edit it any time. Your todos are saved in this browser, so they are here when you come back.",
                ),
              h.a
                .class("btn btn-primary")
                .attr("href", AppRoute.TodoList.href())
                .children("Open my todos"),
            ),
        ),
    );

const NotFoundPageView = <Msg>(h: Html.H<Msg>) =>
  h.div
    .class("card bg-base-100 shadow-sm")
    .children(
      h.div
        .class("card-body items-center text-center")
        .children(
          h.h1.class("card-title text-2xl").children("Page not found"),
          h.p.children(
            "This address doesn't match any page. Check it for typos, or go back to your todos.",
          ),
          h.div
            .class("card-actions pt-2")
            .children(
              h.a
                .class("btn btn-primary")
                .attr("href", AppRoute.TodoList.href())
                .children("Back to my todos"),
            ),
        ),
    );

const InternalErrorPageView = <Msg>(h: Html.H<Msg>) =>
  h.div
    .class("card bg-base-100 shadow-sm")
    .children(
      h.div
        .class("card-body items-center text-center")
        .children(
          h.h1.class("card-title text-2xl").children("Something went wrong"),
          h.p.children(
            "The app hit a problem it can't recover from. Your saved todos are not affected. Go back to the home page and try again.",
          ),
          h.div
            .class("card-actions pt-2")
            .children(
              h.a
                .class("btn btn-primary")
                .attr("href", AppRoute.Home.href())
                .children("Go to the home page"),
            ),
        ),
    );

// MARK: APP

const NavBarView = <Msg>(h: Html.H<Msg>, route: typeof AppRoute.Type) =>
  h.header.class("navbar bg-base-100 shadow-sm").children(
    h.div
      .class("mx-auto flex w-full max-w-2xl items-center justify-between px-2")
      .children(
        h.a
          .class("btn btn-ghost text-xl")
          .attr("href", AppRoute.Home.href())
          .children("Todos"),
        h.a
          .class("btn btn-ghost")
          .attr("href", AppRoute.TodoList.href())
          .attr(
            "aria-current",
            route._tag === "TodoList" || route._tag === "TodoDetail"
              ? "page"
              : undefined,
          )
          .children("My todos"),
      ),
  );

const routeTitle = (route: typeof AppRoute.Type): string =>
  AppRoute.match(route, {
    Home: () => "Todos",
    TodoList: () => "My todos",
    TodoDetail: () => "Todo details",
    NotFound: () => "Page not found",
    InternalError: () => "Something went wrong",
  });

const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
});

/**
 * The root. It holds the route, which the router reports through a
 * Subscription, and renders the page for it.
 *
 * It requires the database operations, which {@link launchFullTodo} provides.
 * `Component.provide` only takes layers that can't fail, and opening the
 * database can, so the database is provided where the app is mounted.
 */
export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({ route: AppRoute }),
  message: AppMessage,
}).make({
  init: ($) => ({ route: $.props.route }),
  update: {
    ChangedRoute: ($, { route }) => $.evolve({ route }),
  },
  subscriptions: ($) => [
    Router.subscription(AppRoute, $.model.route, (route) =>
      AppMessage.ChangedRoute({ route }),
    ),
  ],
  head: ({ model }) => [Head.title(routeTitle(model.route))],
  view: (h, model) =>
    h.div.class("min-h-screen bg-base-200").children(
      NavBarView(h, model.route),
      h.main.class("mx-auto w-full max-w-2xl p-4").children(
        AppRoute.match(model.route, {
          Home: () => HomePageView(h),
          TodoList: () => TodoListPage(h, {}),
          TodoDetail: ({ params }) =>
            TodoDetailPage(h, {
              key: encodeTodoIdForHumans(params.id),
              props: { id: params.id },
            }),
          NotFound: () => NotFoundPageView(h),
          InternalError: () => InternalErrorPageView(h),
        }),
      ),
    ),
});

/**
 * Replaces the app with a plain message when it can't even start, for example
 * when IndexedDB is unavailable. There is no router or component to show an
 * error page yet, so this writes the markup directly.
 */
const renderStartupError = (container: globalThis.Element): void => {
  container.innerHTML = `
    <div class="mx-auto max-w-2xl p-4">
      <div class="alert alert-error" role="alert">
        <span>Todos couldn't open its local storage. Check that your browser allows site data, then reload the page.</span>
      </div>
    </div>
  `;
};

/**
 * Mounts the app in `container` and starts it. Interrupt the returned fiber to
 * stop it.
 *
 * @example
 * ```ts
 * launchApp(document.getElementById("root")!);
 * ```
 */
export const launchApp = (container: globalThis.Element) =>
  BrowserHost.mount(App, Router.props(AppRoute), container).pipe(
    Layer.provide(BrowserRouter.layerHash({ routes: AppRoute })),
    Layer.provide(TodoDbLayer),
    Layer.launch,
    Effect.catch(() => Effect.sync(() => renderStartupError(container))),
    Effect.catchDefect(() => Effect.sync(() => renderStartupError(container))),
    Effect.runFork,
  );
