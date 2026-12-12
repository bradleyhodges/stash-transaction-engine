import { z } from "zod";

import { decimal } from "./money.ts";
import { compileRegex } from "./regex.ts";

const nonempty = (value: object) => Object.keys(value).length > 0;
const text = z
    .string()
    .min(1)
    .max(512)
    .refine((value) => value.trim().length > 0, "Text cannot be blank");
const texts = z.union([text, z.array(text).min(1).max(32)]);
const currency = z.string().regex(/^[A-Z]{3}$/);
const decimalSchema = z
    .union([z.string(), z.number()])
    .refine(
        (value) => decimal(value) !== null,
        "Use a nonnegative decimal with at most 30 integer and 18 fractional digits",
    );
const regex = z
    .union([
        z.string().min(1).max(256),
        z.strictObject({
            pattern: z.string().min(1).max(256),
            flags: z
                .string()
                .regex(/^(?!.*(.).*\1)[ims]*$/)
                .optional(),
        }),
    ])
    .refine((value) => {
        try {
            compileRegex(value);

            return true;
        } catch {
            return false;
        }
    }, "Invalid or unsupported RE2 pattern");

const description = z
    .strictObject({
        eq: text.optional(),
        contains: texts.optional(),
        not_contains: texts.optional(),
        regex: regex.optional(),
        case_sensitive: z.boolean().optional(),
    })
    .refine(
        (value) => Object.keys(value).some((key) => key !== "case_sensitive"),
        "Description needs a condition",
    );

const amount = z
    .strictObject({
        eq: decimalSchema.optional(),
        gt: decimalSchema.optional(),
        gte: decimalSchema.optional(),
        lt: decimalSchema.optional(),
        lte: decimalSchema.optional(),
        currency: z
            .strictObject({
                eq: currency.optional(),
                in: z.array(currency).min(1).max(64).optional(),
            })
            .refine(nonempty, "Currency needs a condition")
            .optional(),
    })
    .refine(nonempty, "Amount needs a condition")
    .refine((value) => {
        const lower = [value.gt, value.gte, value.eq]
            .flatMap((v) => (v === undefined ? [] : [decimal(v)]))
            .filter((v) => v !== null);
        const upper = [value.lt, value.lte, value.eq]
            .flatMap((v) => (v === undefined ? [] : [decimal(v)]))
            .filter((v) => v !== null);
        if (lower.some((l) => upper.some((u) => l > u))) return false;
        if (
            value.gt !== undefined &&
            upper.some((u) => decimal(value.gt) === u)
        )
            return false;
        if (
            value.lt !== undefined &&
            lower.some((l) => decimal(value.lt) === l)
        )
            return false;

        return (
            !value.currency?.eq ||
            !value.currency.in ||
            value.currency.in.includes(value.currency.eq)
        );
    }, "Amount conditions contradict each other");

const optionalLabel = z.string().trim().min(1).max(256).nullable().optional();
export const identitySchema = z.strictObject({
    brand: z.string().trim().min(1).max(256),
    domain: z
        .string()
        .max(253)
        .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/)
        .nullable()
        .optional(),
    entity: optionalLabel,
    description: z.string().trim().min(1).max(2000).nullable().optional(),
    help: z
        .url()
        .max(2048)
        .refine((value) => {
            const url = new URL(value);

            return url.protocol === "https:" && !url.username && !url.password;
        }, "Help must be a credential-free HTTPS URL")
        .nullable()
        .optional(),
    abn: z
        .string()
        .regex(/^[0-9]{11}$/)
        .refine((value) => {
            const weights = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];

            return (
                [...value].reduce(
                    (sum, digit, i) =>
                        sum +
                        (Number(digit) - (i === 0 ? 1 : 0)) * (weights[i] ?? 0),
                    0,
                ) %
                    89 ===
                0
            );
        }, "Invalid ABN checksum")
        .nullable()
        .optional(),
    location: optionalLabel,
    phone: z
        .string()
        .regex(/^\+[1-9][0-9]{6,14}$/)
        .nullable()
        .optional(),
});

/** Strict source schema also produces the editor JSON Schema during generation. */
export const ruleSchema = z.strictObject({
    id: z
        .string()
        .max(100)
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    priority: z.number().int().min(0).max(10000).default(0),
    match: z
        .strictObject({
            description: description.optional(),
            amount: amount.optional(),
            debit: z.boolean().optional(),
        })
        .refine(nonempty, "A rule needs at least one condition"),
    identity: identitySchema,
});
export const ruleDocumentSchema = ruleSchema.omit({ id: true });
export type Rule = z.infer<typeof ruleSchema>;
export type RuleInput = z.input<typeof ruleSchema>;
