import { blockedCharacters } from '../../shared/texting.js';

// CNT-1–3. Conservative English practice fixtures only. No age verification or live carrier decision.
type Category =
  | "tobacco" | "cannabis" | "alcohol" | "gambling"
  | "characters" | "finance" | "adult" | "weapons" | "hate";

// Common Cyrillic and Greek lookalikes; not an exhaustive confusables table.
const LOOKALIKES: Record<string, string> = {
  а: "a", е: "e", о: "o", р: "p", с: "c", х: "x", у: "y", і: "i", ѕ: "s",
  α: "a", ο: "o", ν: "v", ι: "i",
};

const term = (source: string): RegExp =>
  new RegExp(`(?:^| )(?:${source})(?= |$)`, "u");

const RULES: ReadonlyArray<readonly [Category, RegExp]> = [
  ["tobacco", term(
    "tobacco|cigarettes?|cigars?|e ?cig(?:arette)?s?|vap(?:e|es|ing)|nicotine|e ?liquids?|hookah|juul",
  )],
  ["cannabis", term(
    "cannabis|marijuana|c ?b ?d|t ?h ?c|(?:buy|order) weed|weed delivery",
  )],
  ["alcohol", term(
    "alcohol|(?<!root )beers?|wines?|vodka|whiske?y|tequila|rum|gin|champagne|liquor|" +
    "(?<!(?:shrimp|prawn|fruit) )cocktails?(?! (?:dress(?:es)?|attire|sauce)(?: |$))",
  )],
  ["gambling", term(
    "gambling|casinos?|sportsbooks?|sports (?:betting|bets?)|online (?:poker|slots)|slot machines?|free spins|place (?:a|your) bets?",
  )],
  ["finance", term(
    "payday (?:loans?|lenders?|advances?)|debt (?:relief|settlement|forgiveness)|erase your debts?|high risk loans?|credit repair|guaranteed (?:investment )?returns",
  )],
  ["adult", term(
    "porn|pornography|xxx|onlyfans|adult (?:content|videos?)|nude (?:photos?|pics?)|sex toys?|escort services?|cam girls?",
  )],
  ["weapons", term(
    "firearms?|handguns?|rifles?|pistols?|ammo|ammunition|ar ?15s?|gun (?:show|sale)|(?:buy|order) guns?",
  )],
  ["hate", term(
    "white power|heil hitler|(?:are|is) (?:all )?(?:vermin|subhuman|filth)|exterminate all",
  )],
];

function normalize(body: string): string {
  return body
    .normalize("NFKD")
    .replace(/[\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .toLowerCase()
    .replace(/[аеорсхуіѕαονι]/gu, (c) => LOOKALIKES[c] ?? c)
    // Join punctuated spellings such as "v.a.p.e".
    .replace(
      /(?<![\p{L}\p{N}])(?:\p{L}[^\p{L}\p{N}\s]){2,}\p{L}(?![\p{L}\p{N}])/gu,
      (word) => word.replace(/[^\p{L}]/gu, ""),
    )
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function screenMessage(body: string): Category[] {
  const text = normalize(body);
  const hits = RULES.filter(([, pattern]) => pattern.test(text)).map(([code]) => code);
  if (blockedCharacters(body).length) hits.push('characters');
  return hits;
}
