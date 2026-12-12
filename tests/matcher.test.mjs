import assert from "node:assert/strict";
import { test } from "node:test";

import { createMatcher } from "../matcher.ts";
import { fromRedbark } from "../redbark.ts";

const rule = (match, extra = {}) => ({
    id: "example",
    match,
    identity: { brand: "Example", domain: "example.com" },
    ...extra,
});
const txn = {
    description: "PAYPAL *EXAMPLE SYDNEY",
    amount: { value: "19.99", currency: "AUD" },
    debit: true,
};
const matches = (match, input = txn) =>
    createMatcher([rule(match)])(input).status === "matched";

test("all description operators and list entries are AND, with normalized text", () => {
    const conditions = {
        description: {
            eq: "paypal *example sydney",
            contains: ["PAYPAL", "EXAMPLE"],
            not_contains: ["REFUND", "OTHER"],
            regex: { pattern: "^PAYPAL \\*EXAMPLE", flags: "i" },
        },
    };
    assert.equal(
        matches(conditions, {
            ...txn,
            description: "  paypal\t*example   SYDNEY  ",
        }),
        true,
    );
    assert.equal(
        matches(conditions, { ...txn, description: "PAYPAL *OTHER SYDNEY" }),
        false,
    );
    assert.equal(
        matches({ description: { contains: ["PAYPAL", "MISSING"] } }),
        false,
    );
    assert.equal(
        matches({ description: { not_contains: ["REFUND", "SYDNEY"] } }),
        false,
    );
    assert.equal(
        matches({ description: { eq: "ＡＢＣ" } }, { description: "abc" }),
        true,
    );
});

test("case sensitivity and regex flags are explicit and regex has search semantics", () => {
    assert.equal(
        matches({
            description: { eq: "paypal *example sydney", case_sensitive: true },
        }),
        false,
    );
    assert.equal(matches({ description: { regex: "example" } }), false);
    assert.equal(
        matches({ description: { regex: { pattern: "example", flags: "i" } } }),
        true,
    );
    assert.equal(matches({ description: { regex: "EXAMPLE" } }), true);
});

test("exact decimal comparisons cover every operator without number rounding", () => {
    assert.equal(
        matches({
            amount: {
                eq: "19.990",
                gte: "19.99",
                lte: "19.99",
                gt: "19.98",
                lt: "20",
            },
        }),
        true,
    );
    for (const op of ["lt", "gt"])
        assert.equal(matches({ amount: { [op]: "19.99" } }), false);
    assert.equal(
        matches(
            { amount: { eq: "9007199254740993.01" } },
            { amount: { value: "9007199254740993.01" } },
        ),
        true,
    );
    assert.equal(
        matches(
            { amount: { eq: "9007199254740993.01" } },
            { amount: { value: "9007199254740993.02" } },
        ),
        false,
    );
    assert.equal(matches({ amount: { eq: 19.99 } }), true);
});

test("currency membership and debit combine with amount and text", () => {
    const match = {
        description: { contains: "EXAMPLE" },
        amount: { gte: "1", currency: { eq: "AUD", in: ["AUD", "USD"] } },
        debit: true,
    };
    assert.equal(matches(match), true);
    assert.equal(matches(match, { ...txn, debit: false }), false);
    assert.equal(
        matches(match, { ...txn, amount: { value: "19.99", currency: "EUR" } }),
        false,
    );
    assert.equal(matches({ debit: false }, { debit: false }), true);
});

test("amount limits preserve valid boundary values and ignore oversized provider fields", () => {
    const amount = `${"9".repeat(30)}.${"9".repeat(18)}`;
    assert.equal(
        matches({ amount: { eq: amount } }, { amount: { value: amount } }),
        true,
    );
    assert.equal(
        matches({ amount: { gt: "0" } }, { amount: { value: `${amount}9` } }),
        false,
    );
    assert.equal(
        matches(
            { amount: { currency: { eq: "AUD" } } },
            { amount: { currency: "AUDD" } },
        ),
        false,
    );
    assert.equal(
        fromRedbark({ amount: `-${"9".repeat(30)}`, currency: "aud" }).debit,
        true,
    );
    assert.deepEqual(
        fromRedbark({
            description: "Example",
            amount: "9".repeat(32),
            currency: "AUD",
        }),
        { description: "Example" },
    );
});

test("missing, malformed and oversized required input fails closed", () => {
    for (const currency of [3, {}, false]) {
        assert.equal(
            matches(
                { amount: { currency: { eq: "AUD" } } },
                { amount: { currency } },
            ),
            false,
        );
    }
    assert.deepEqual(createMatcher([rule({ debit: true })])(null), {
        status: "unmatched",
    });
    for (const match of [
        { description: { not_contains: "REFUND" } },
        { amount: { gt: "0" } },
        { amount: { currency: { in: ["AUD"] } } },
        { debit: false },
    ]) {
        assert.equal(matches(match, {}), false);
    }
    for (const value of [
        NaN,
        Infinity,
        -1,
        "-1",
        "1e3",
        "",
        null,
        "0".repeat(100),
    ]) {
        assert.equal(
            matches({ amount: { gte: "0" } }, { amount: { value } }),
            false,
        );
    }
    assert.equal(
        matches(
            { description: { contains: "EXAMPLE" } },
            { description: `EXAMPLE${"x".repeat(4096)}` },
        ),
        false,
    );
});

test("priority wins deterministically and ties fail as ambiguous regardless of order", () => {
    const broad = rule(
        { description: { contains: "PAYPAL" } },
        { id: "broad", priority: 1 },
    );
    const narrow = rule(
        { description: { contains: "EXAMPLE" } },
        { id: "narrow", priority: 2 },
    );
    assert.equal(createMatcher([broad, narrow])(txn).rule.id, "narrow");
    assert.equal(createMatcher([narrow, broad])(txn).rule.id, "narrow");
    for (const rules of [
        [broad, { ...narrow, priority: 1 }],
        [{ ...narrow, priority: 1 }, broad],
    ]) {
        assert.deepEqual(createMatcher(rules)(txn), {
            status: "ambiguous",
            ruleIds: ["broad", "narrow"],
        });
    }
    assert.deepEqual(createMatcher([broad])({ description: "OTHER" }), {
        status: "unmatched",
    });
});

test("invalid catalogue rules fail at compile time", () => {
    for (const match of [
        {},
        { description: {} },
        { description: { contains: [] } },
        { description: { contains: " " } },
        { description: { includes: "x" } },
        { amount: {} },
        { amount: { eq: "-1" } },
        { amount: { gte: "20", lt: "10" } },
        { amount: { currency: { in: [] } } },
        { debit: "true" },
        { description: { regex: "(a)\\1" } },
        { description: { regex: "(?=a)" } },
        { description: { regex: { pattern: "a", flags: "g" } } },
    ]) {
        assert.throws(
            () => createMatcher([rule(match)]),
            undefined,
            JSON.stringify(match),
        );
    }
    assert.throws(() =>
        createMatcher([rule({ debit: true }), rule({ debit: true })]),
    );
    assert.throws(() =>
        createMatcher([
            rule(
                { debit: true },
                {
                    identity: {
                        brand: "Example",
                        domain: "https://example.com",
                    },
                },
            ),
        ]),
    );
});

test("nested quantifiers cannot catastrophically backtrack", {
    timeout: 1500,
}, () => {
    assert.equal(
        matches(
            { description: { regex: "^(a+)+$" } },
            { description: `${"a".repeat(4000)}!` },
        ),
        false,
    );
});

test("Redbark adapter converts signed minor units exactly across currency exponents", () => {
    for (const [currency, amount, expected] of [
        ["AUD", -1999, "19.99"],
        ["JPY", -1999, "1999"],
        ["KWD", "-1999", "1.999"],
        ["AUD", "-900719925474099301", "9007199254740993.01"],
    ]) {
        const input = fromRedbark({ description: "EXAMPLE", amount, currency });
        assert.deepEqual(input, {
            description: "EXAMPLE",
            amount: { value: expected, currency },
            debit: true,
        });
    }
    assert.equal(fromRedbark({ amount: 120, currency: "AUD" }).debit, false);
    assert.equal(fromRedbark({ amount: 0, currency: "AUD" }).debit, undefined);
    for (const amount of [Number.MAX_SAFE_INTEGER + 1, 1.5, "1e3"]) {
        assert.equal(
            fromRedbark({ amount, currency: "AUD" }).amount,
            undefined,
        );
    }
    assert.equal(
        fromRedbark({ amount: -100, currency: "XXX" }).amount,
        undefined,
    );
});
