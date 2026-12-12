import assert from "node:assert/strict";
import { test } from "node:test";

import { fromRedbark, matchTransaction } from "../index.ts";

test("store numbers, localities and processors resolve to one trading brand", () => {
    for (const [description, brand] of [
        ["MCDONALDS COLLIE", "McDonald's"],
        ["MCDONALDS WESTMINSTE", "McDonald's"],
        ["WOOLWORTHS 4335", "Woolworths"],
        ["WOOLWORTHS 4319 WESTMINSTER AUS", "Woolworths"],
        ["Woolworths Online AU Bella Vista AUS", "Woolworths"],
        ["DAN MURPHY'S 4164", "Dan Murphy's"],
        ["SMP*Carine Barbers 4 Carine WA", "Carine Barbers"],
        ["BWS 1234 PERTH AUS", "BWS"],
        ["AMAZON AU MARKETPLACE SYDNEY AUS", "Amazon"],
        ["AMAZON AU RETAIL Sydney AU", "Amazon"],
        ["PAYPAL * MEDSHOP AUS 0394844100 AUS", "Medshop"],
        ["PAYPAL *MEDSHOP AUS 0394844100 AUS", "Medshop"],
        ["PAYPAL *ANTI ACNE ANTI 35314369001 GBR", "Pore Favor"],
        ["PAYPAL * ANTI ACNE ANTI 35314369001 GBR", "Pore Favor"],
    ]) {
        const match = matchTransaction(
            fromRedbark({ description, amount: -1000, currency: "AUD" }),
        );
        assert.equal(match.status, "matched", description);
        assert.equal(match.rule.identity.brand, brand);
    }
});

test("brand rules do not capture similar unrelated names or foreign currency", () => {
    for (const description of [
        "MCDONALDSON SERVICES",
        "WOOLWORTHSTON SERVICES",
        "NOT BWS",
        "CARINE BARBERSHOP SUPPLIES",
    ]) {
        assert.equal(
            matchTransaction(
                fromRedbark({ description, amount: -1000, currency: "AUD" }),
            ).status,
            "unmatched",
        );
    }
    assert.equal(
        matchTransaction(
            fromRedbark({
                description: "WOOLWORTHS 4335",
                amount: -1000,
                currency: "ZAR",
            }),
        ).status,
        "unmatched",
    );
});
