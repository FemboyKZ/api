const request = require("supertest");

jest.mock("../../src/services/comms/chat", () => ({
  addMessage: jest.fn(() => ({ id: 1 })),
  listServers: jest.fn(),
  wait: jest.fn(),
}));

const app = require("../../src/app");
const chat = require("../../src/services/comms/chat");
const { ADMIN_API_KEY } = process.env;

const authed = (req) => req.set("Authorization", `Bearer ${ADMIN_API_KEY}`);

describe("cross-chat endpoints", () => {
  beforeEach(() => jest.clearAllMocks());

  it("GET /chat/players answers without the calling server", async () => {
    chat.listServers.mockResolvedValue([{ alias: "TEST #2" }]);

    const res = await authed(
      request(app).get("/chat/players?ip=10.0.0.1&port=27015"),
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ servers: [{ alias: "TEST #2" }] });
    expect(chat.listServers).toHaveBeenCalledWith("10.0.0.1:27015");
  });

  it("GET /chat/players answers a repeat request in full", async () => {
    chat.listServers.mockResolvedValue([]);
    const first = await authed(request(app).get("/chat/players"));
    const again = await authed(
      request(app)
        .get("/chat/players")
        .set("If-None-Match", first.headers.etag || "*"),
    );
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ servers: [] });
  });

  it("GET /chat/players is a 500 when the database fails", async () => {
    chat.listServers.mockRejectedValue(new Error("down"));
    const res = await authed(request(app).get("/chat/players"));
    expect(res.status).toBe(500);
  });

  it("POST /chat/messages passes the hidden games on", async () => {
    await authed(request(app).post("/chat/messages")).send({
      ip: "10.0.0.1",
      port: 27015,
      message: "hi",
      hidden_games: ["csgo"],
    });
    expect(chat.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({ hiddenGames: ["csgo"] }),
    );
  });
});
