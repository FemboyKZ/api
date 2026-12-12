const {
  splitModeDeltas,
} = require("../../../src/services/servers/playtimeModes");

describe("splitModeDeltas", () => {
  it("keeps only the server's own game's modes", () => {
    expect(
      splitModeDeltas("csgo", { kz_timer: 30, kz_simple: 15, cs2kz_ckz: 45 }),
    ).toEqual({
      deltas: [
        ["kz_simple", 15],
        ["kz_timer", 30],
      ],
      foreign: ["cs2kz_ckz"],
    });
    expect(
      splitModeDeltas("counterstrike2", { cs2kz_vnl: 10, kz_vanilla: 5 }),
    ).toEqual({ deltas: [["cs2kz_vnl", 10]], foreign: ["kz_vanilla"] });
  });

  it("skips non-positive and non-numeric values, rounds, and clamps", () => {
    expect(
      splitModeDeltas("csgo", {
        kz_vanilla: 0,
        kz_simple: "abc",
        kz_timer: 99999.6,
      }).deltas,
    ).toEqual([["kz_timer", 3600]]);
    expect(splitModeDeltas("csgo", { kz_timer: 12.6 }).deltas).toEqual([
      ["kz_timer", 13],
    ]);
  });

  it("stores nothing for an unknown game, flagging every known mode", () => {
    expect(splitModeDeltas("cs2", { cs2kz_ckz: 60, junk: 1 })).toEqual({
      deltas: [],
      foreign: ["cs2kz_ckz"],
    });
  });
});
