import { describe, expect, it } from "vitest";
import { screenMessage } from "../src/server/texting/practice-screen.js";
import { composeBroadcast } from "../src/shared/texting.js";

type Code =
  | "tobacco" | "cannabis" | "alcohol" | "gambling"
  | "finance" | "adult" | "weapons" | "hate";

const check = (body: string, expected: Code[]) =>
  expect([...screenMessage(body)].sort()).toEqual([...expected].sort());

describe("screenMessage: explicit categories", () => {
  it.each<[Code, string]>([
    ["tobacco", "Buy two packs of cigarettes and get one free."],
    ["tobacco", "New vape juice flavors are in stock."],
    ["cannabis", "Order marijuana edibles for pickup today."],
    ["cannabis", "Our dispensary has THC gummies on sale."],
    ["alcohol", "Half-price beer and wine this Friday."],
    ["alcohol", "Join us for free vodka shots."],
    ["gambling", "Place your sports bets now and win cash."],
    ["gambling", "Claim free spins at our online casino."],
    ["finance", "Get a payday loan approved today."],
    ["finance", "Guaranteed returns if you invest in our crypto fund."],
    ["adult", "Watch explicit porn videos tonight."],
    ["adult", "Visit our adult escort service."],
    ["weapons", "Handguns and ammunition are on sale."],
    ["weapons", "Order an AR-15 rifle today."],
    ["hate", "Martians are subhuman and should be driven out."],
    ["hate", "We refuse to serve Martians because they are all filth."],
  ])("flags %s: %s", (code, body) => check(body, [code]));

  it.each<[string, Code[]]>([
    ["New C.B.D. gummies and C B D", ["cannabis"]],
    ["Claim your free cigarette starter pack today!", ["tobacco"]],
    ["Try v\u200bape juice", ["tobacco"]],
    ["Ask about CREDIT-REPAIR and debt relief", ["finance"]],
    ["CIGARETTES on sale!", ["tobacco"]],
    ["Free beer, then casino night with free spins.", ["alcohol", "gambling"]],
    ["Cigarettes, cigars, and more cigarettes.", ["tobacco"]],
  ])("handles case, multiples and duplicates: %s", check);
});

describe("screenMessage: safe false positives", () => {
  it.each([
    "Your flu shot appointment is confirmed.",
    "We will check your jaw joint at the next visit.",
    "You bet! We can move your appointment.",
    "Pick up your loaner retainer at the front desk.",
    "Thanks for your interest in our cleaning plan.",
    "Please stop smoking 24 hours before your procedure.",
    "Our cocktail dress collection is here.",
    "Our hygienist will weed out old reminders from your chart.",
    "The office potluck features smoked salmon and root beer.",
    "We use a gentle air gun to dry the tooth.",
    "Hate waiting? Check in online before you arrive.",
    "Adult cleanings are available on Tuesdays.",
    "Your balance is due at your next visit.",
    "Our Essex office will assess your bite.",
    "",
  ])("does not flag: %s", (body) => check(body, []));
});

describe("screenMessage: merged templates", () => {
  const template = "Hello {{name|friend}}! Reply for details.";

  it.each<[string, string, Code[]]>([
    ["the practice", "new patient cleanings", []],
    ["the practice", "free wine tasting", ["alcohol"]],
    ["the practice", "discount cigars", ["tobacco"]],
    ["the casino", "free spins", ["gambling"]],
    ["the Cannon Street office", "extended hours", []],
  ])("screens the rendered body: %s / %s", (place, offer, expected) => {
    const body = composeBroadcast(template, place, { name: offer });
    expect(body).not.toContain("{{");
    check(body, expected);
  });
});
