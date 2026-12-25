/**
 * Native query compiler loader — loads the Rust `eon-query` NAPI binary and
 * exposes the JSON compile boundary to TypeScript.
 *
 * The binary is `index.<suffix>.node` at the package root in a checkout (built
 * by `pnpm --filter @c9up/eon build:napi`), or the platform package
 * `@c9up/eon-<suffix>` in an install. Loading is lazy and fails loud: a miss
 * throws a coded error naming what to install — never a silent `null`.
 */

import { randomUUID } from "node:crypto";
import { arch, platform } from "node:process";
import type { ErrorClass } from "@c9up/flare";
import {
	E_EON_ALTER_EMPTY,
	E_EON_FILL_REQUIRES_INTERVAL,
	E_EON_IMMUTABLE_DB_OPTION,
	E_EON_INTERNAL,
	E_EON_INVALID_CACHEMODEL,
	E_EON_INVALID_DB_OPTION,
	E_EON_INVALID_DURATION,
	E_EON_INVALID_FILL,
	E_EON_INVALID_INSERT,
	E_EON_INVALID_ORDER_DIRECTION,
	E_EON_INVALID_PRECISION,
	E_EON_INVALID_PSEUDO_COLUMN,
	E_EON_INVALID_SELECT,
	E_EON_INVALID_SELECT_FUNCTION,
	E_EON_INVALID_SPEC,
	E_EON_INVALID_TTL,
	E_EON_INVALID_WAL_LEVEL,
	E_EON_KEEP_TOO_SMALL,
	E_EON_NAPI_NOT_FOUND,
	E_EON_NAPI_UNSUPPORTED,
	E_EON_OFFSET_REQUIRES_LIMIT,
	E_EON_PARAM_PRECISION,
	E_EON_SLIDING_REQUIRES_INTERVAL,
	E_EON_UNKNOWN_DB_OPTION,
	E_INVALID_CLAUSE_TYPE,
	E_INVALID_WHERE_GROUP,
	E_INVALID_WHERE_VALUE,
	E_JSON_TAG_RULE,
	E_LENGTH_REQUIRED,
	E_NAME_COLLISION,
	E_TAGS_REQUIRED,
	E_TS_REQUIRED,
	E_TYPE_NOT_TAGGABLE,
	E_UNSAFE_IDENTIFIER,
	E_UNSAFE_LITERAL,
	E_UNSAFE_OPERATOR,
	E_UNSUPPORTED_CLIENT,
} from "../errors.js";
import {
	hasFunctions,
	loadNativeBinary,
	muslHint,
	outdatedNodeFix,
	supportedTargets,
} from "../vendor/nativeBinary.js";

/**
 * The compiler's surface, as the Rust declares it.
 *
 * Derived from `../native/generated.js` — written by `pnpm build:napi-types`
 * from napi-derive's own `type-def` output — rather than restated here, where
 * nothing would notice a `pub fn` gaining a parameter or changing its return.
 */
const NATIVE_CALLS = ["compileStatement", "quoteIdent"] as const;

type NativeBinding = Pick<
	typeof import("../native/generated.js"),
	(typeof NATIVE_CALLS)[number]
>;

/** Both calls below, checked at load: a stale binary loads just as well. */
function isNativeBinding(value: unknown): value is NativeBinding {
	return hasFunctions(value, NATIVE_CALLS);
}

/** The only dialect eon compiles today (AD10 single-variant seam). */
export type EonDialect = "tdengine";

export interface CompiledStatement {
	statements: string[];
	params: unknown[];
}

/**
 * The npm name the platform packages derive from: `@c9up/eon-<suffix>`, one
 * per target, each an optional dependency pinned to this version.
 */
const PACKAGE_NAME = "@c9up/eon";

let native: NativeBinding | undefined;

/**
 * What to do about a missing compiler, phrased for whoever has to fix it.
 *
 * An application installs the platform package; a checkout of eon builds the
 * local binary. The load error itself is not in here: it names paths on the
 * host, so it travels as the refusal's `cause` instead of its message.
 */
function remedy(
	suffix: string | undefined,
	platformPackage: string | undefined,
): string {
	if (suffix === undefined) {
		return `no prebuilt binary for ${platform}-${arch}; eon ships one for ${supportedTargets().join(", ")}.`;
	}
	if (platformPackage === undefined) {
		return `index.${suffix}.node failed to load. Rebuild it: cd packages/eon && pnpm build:napi`;
	}
	const outdatedNode = outdatedNodeFix();
	if (outdatedNode !== undefined) return outdatedNode;
	return (
		`install ${platformPackage} at the exact version of ${PACKAGE_NAME}: it is the optional dependency that carries the ${suffix} binary, ` +
		"and an install that omits optional dependencies skips it. " +
		`In a checkout of eon, build it instead: pnpm build:napi.${muslHint()}`
	);
}

/**
 * Resolve and cache the NAPI binding. Throws a descriptive error on an
 * unsupported platform or a missing/unloadable binary — never returns/stores
 * `null`. Called lazily so importing the package does not require a built
 * binary (typecheck, type-only consumers), but any actual compile fails loud.
 */
function loadNative(): NativeBinding {
	if (native) return native;
	// The resolution is shared; the refusal is not. Both codes below are eon's,
	// and a caller branches on them.
	const attempt = loadNativeBinary(isNativeBinding, NATIVE_CALLS, {
		packageName: PACKAGE_NAME,
	});
	if (!attempt.loaded) {
		const fix = remedy(attempt.suffix, attempt.platformPackage);
		if (attempt.suffix === undefined) {
			throw new E_EON_NAPI_UNSUPPORTED([fix]);
		}
		throw new E_EON_NAPI_NOT_FOUND(
			[fix],
			attempt.cause !== undefined ? { cause: attempt.cause } : undefined,
		);
	}
	native = attempt.binary;
	return attempt.binary;
}

/**
 * i64 / nanosecond-timestamp precision guard for the JSON compile boundary.
 *
 * JS `number` cannot represent integers beyond 2^53 (`Number.MAX_SAFE_INTEGER`),
 * yet a TDengine nanosecond `ts` (~1.7e18) or a `BIGINT` column needs full i64.
 * A plain `JSON.stringify` throws on `bigint` and would silently truncate an
 * unsafe-integer `number`; a plain `JSON.parse` truncates any i64 echoed back.
 *
 * Inbound  — `bigint` params are carried as bare integer literals (`serde_json`
 *            reads them as i64); a `number` that is an unsafe integer is already
 *            lossy, so it is rejected loud rather than compiled corrupted.
 * Outbound — integer literals beyond the safe range are revived as `bigint`
 *            using the `JSON.parse` source context (Node ≥22), so no echoed
 *            param is silently narrowed to a lossy double.
 */
function stringifyPrecisionSafe(spec: object): string {
	// A per-call nonce makes the bigint carrier impossible to collide with — or
	// forge from — caller-supplied string/key data: the marker only exists once
	// this call mints it, so no inbound value can already contain it. (A fixed
	// sentinel let a legitimate string param `"__eon_i64__42"` be silently
	// rewritten to the integer 42, and a matching object key produced invalid
	// JSON that hard-failed in serde.)
	const open = `__eon_i64_${randomUUID().replace(/-/g, "")}__`;
	let sawBigInt = false;
	const json = JSON.stringify(spec, (_key, value: unknown) => {
		if (typeof value === "bigint") {
			if (value < -9223372036854775808n || value > 9223372036854775807n) {
				throw new E_EON_PARAM_PRECISION([
					`bigint param ${value} is outside the signed 64-bit range; TDengine BIGINT cannot represent it (it would silently narrow to a lossy float in the compiler).`,
				]);
			}
			sawBigInt = true;
			return `${open}${value.toString()}__`;
		}
		if (typeof value === "number" && !Number.isFinite(value)) {
			// NaN / ±Infinity have no SQL-literal form: `JSON.stringify` maps them to
			// `null`, which would silently become a NULL literal (a dropped LIMIT →
			// full scan, a FILL(VALUE, NULL), or a never-matching WHERE). Reject loud.
			throw new E_EON_PARAM_PRECISION([
				`non-finite number param (${value}) has no SQL-literal representation; it would silently serialise to NULL.`,
			]);
		}
		if (
			typeof value === "number" &&
			Number.isInteger(value) &&
			!Number.isSafeInteger(value)
		) {
			throw new E_EON_PARAM_PRECISION([
				`integer param ${value} exceeds the JS safe-integer range (2^53) and has already lost precision. Pass i64 / nanosecond-timestamp params as bigint.`,
			]);
		}
		return value;
	});
	if (!sawBigInt) return json;
	// Rewrite ONLY the nonced markers this call emitted → bare integer literals
	// that serde_json reads as i64. Anchored to the nonce (hex, no regex
	// metachars), so caller data of the shape `"__eon_i64__42"` is left intact.
	const token = new RegExp(`"${open}(-?\\d+)__"`, "g");
	return json.replace(token, "$1");
}

interface ReviverContext {
	source: string;
}

function parsePrecisionSafe(json: string): CompiledStatement {
	const parsed: CompiledStatement = JSON.parse(
		json,
		(_key, value: unknown, context?: ReviverContext) => {
			if (
				typeof value === "number" &&
				Number.isInteger(value) &&
				!Number.isSafeInteger(value)
			) {
				// An i64 the Rust compiler echoed back as a bare integer literal.
				// Revive it losslessly from the raw source text (Node ≥22). If the
				// runtime does not expose `context.source` the double is already
				// lossy — fail loud rather than silently narrow it (`engines` is
				// only advisory; a bundler/older runtime could reach here).
				if (context !== undefined && /^-?\d+$/.test(context.source)) {
					return BigInt(context.source);
				}
				throw new E_EON_PARAM_PRECISION([
					`cannot losslessly revive the i64 value ${value}: this runtime does not expose the JSON.parse source context (Node ≥22 required); it would otherwise be silently narrowed to a lossy double.`,
				]);
			}
			return value;
		},
	);
	return parsed;
}

/** The codes the Rust compiler writes at the start of a refusal (`CODE: text`). */
const COMPILER_CODES = new Map<string, ErrorClass<[string]>>([
	["E_EON_INVALID_DURATION", E_EON_INVALID_DURATION],
	["E_EON_INVALID_FILL", E_EON_INVALID_FILL],
	["E_EON_FILL_REQUIRES_INTERVAL", E_EON_FILL_REQUIRES_INTERVAL],
	["E_EON_SLIDING_REQUIRES_INTERVAL", E_EON_SLIDING_REQUIRES_INTERVAL],
	["E_EON_OFFSET_REQUIRES_LIMIT", E_EON_OFFSET_REQUIRES_LIMIT],
	["E_EON_INVALID_ORDER_DIRECTION", E_EON_INVALID_ORDER_DIRECTION],
	["E_EON_INVALID_PSEUDO_COLUMN", E_EON_INVALID_PSEUDO_COLUMN],
	["E_EON_INVALID_SELECT", E_EON_INVALID_SELECT],
	["E_EON_INVALID_SELECT_FUNCTION", E_EON_INVALID_SELECT_FUNCTION],
	["E_EON_INVALID_DB_OPTION", E_EON_INVALID_DB_OPTION],
	["E_EON_UNKNOWN_DB_OPTION", E_EON_UNKNOWN_DB_OPTION],
	["E_EON_IMMUTABLE_DB_OPTION", E_EON_IMMUTABLE_DB_OPTION],
	["E_EON_INVALID_TTL", E_EON_INVALID_TTL],
	["E_EON_INVALID_WAL_LEVEL", E_EON_INVALID_WAL_LEVEL],
	["E_EON_INVALID_CACHEMODEL", E_EON_INVALID_CACHEMODEL],
	["E_EON_INVALID_PRECISION", E_EON_INVALID_PRECISION],
	["E_EON_KEEP_TOO_SMALL", E_EON_KEEP_TOO_SMALL],
	["E_TS_REQUIRED", E_TS_REQUIRED],
	["E_TAGS_REQUIRED", E_TAGS_REQUIRED],
	["E_JSON_TAG_RULE", E_JSON_TAG_RULE],
	["E_TYPE_NOT_TAGGABLE", E_TYPE_NOT_TAGGABLE],
	["E_LENGTH_REQUIRED", E_LENGTH_REQUIRED],
	["E_NAME_COLLISION", E_NAME_COLLISION],
	["E_INVALID_CLAUSE_TYPE", E_INVALID_CLAUSE_TYPE],
	["E_INVALID_WHERE_GROUP", E_INVALID_WHERE_GROUP],
	["E_INVALID_WHERE_VALUE", E_INVALID_WHERE_VALUE],
	["E_UNSAFE_IDENTIFIER", E_UNSAFE_IDENTIFIER],
	["E_UNSAFE_LITERAL", E_UNSAFE_LITERAL],
	["E_UNSAFE_OPERATOR", E_UNSAFE_OPERATOR],
	["E_EON_INVALID_INSERT", E_EON_INVALID_INSERT],
	["E_EON_ALTER_EMPTY", E_EON_ALTER_EMPTY],
	["E_UNSUPPORTED_CLIENT", E_UNSUPPORTED_CLIENT],
	["E_EON_INVALID_SPEC", E_EON_INVALID_SPEC],
	["E_EON_INTERNAL", E_EON_INTERNAL],
]);

/**
 * The compiler refuses with a plain `Error` whose message starts with its
 * code. Read it back into the matching eon error, the compiler's own error
 * kept as `cause`; a message without a known code is rethrown as it came.
 */
function compilerError(failure: unknown): unknown {
	if (!(failure instanceof Error)) return failure;
	const coded = /^(E_[A-Z_]+): /.exec(failure.message);
	const ErrorClass = coded ? COMPILER_CODES.get(coded[1] ?? "") : undefined;
	if (!coded || !ErrorClass) return failure;
	return new ErrorClass([failure.message.slice(coded[0].length)], {
		cause: failure,
	});
}

/**
 * Compile a tagged statement spec (`{ kind: 'select' | 'insert', ... }`) into
 * `{ statements, params }` via the Rust compiler.
 */
export function compileStatementNative(
	spec: object,
	dialect: EonDialect = "tdengine",
): CompiledStatement {
	const payload = stringifyPrecisionSafe(spec);
	const binding = loadNative();
	let json: string;
	try {
		json = binding.compileStatement(payload, dialect);
	} catch (failure) {
		throw compilerError(failure);
	}
	return parsePrecisionSafe(json);
}

/** Validate and backtick-quote a TDengine identifier via the Rust seam. */
export function quoteIdentNative(name: string): string {
	const binding = loadNative();
	try {
		return binding.quoteIdent(name);
	} catch (failure) {
		throw compilerError(failure);
	}
}
