import { expect, test } from "bun:test"
import { countryName, placeAt } from "./places.js"

// What the Place line stands on, with the list as shipped: the nearest town and its country's code; a city's numbered
// districts are the city; past 25 km of any town the country alone, across the antimeridian too; in the open sea an
// empty code (looked at, never again); a country's name is the short one, on every device.
test("placeAt: the nearest town, districts folded, the country alone far out and across 180°, an empty code at sea; short country names", async () => {
  expect(await placeAt([47.3769, 8.5417])).toEqual({ city: "Zürich", cc: "CH" })
  expect(await placeAt([48.8925, 2.3444])).toEqual({ city: "Paris", cc: "FR" }) // Paris 18 Buttes-Montmartre
  expect(await placeAt([43.4, 8.2])).toEqual({ cc: "IT" }) // the Ligurian Sea, 40 km out
  expect(await placeAt([-16.78, -179.8])).toEqual({ cc: "FJ" }) // across the antimeridian: Savusavu, at 179.34
  expect(await placeAt([45, -35])).toEqual({ cc: "" }) // mid-Atlantic: looked at, nowhere
  expect(["CN", "LA", "US", "KR"].map(countryName)).toEqual(["China", "Laos", "United States", "South Korea"])
})
