
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { Chess } = require("chess.js");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static("public"));

const games = new Map();
const invitations = new Map();
let waitingPlayer = null;

function sendState(room) {
  const game = games.get(room);
  if (!game) return;

  io.to(room).emit("gameState", {
    fen: game.chess.fen(),
    history: game.chess.history(),
    turn: game.chess.turn(),
    status: game.chess.game_over()
      ? game.chess.in_checkmate()
        ? "Checkmate"
        : "Draw"
      : game.chess.in_check()
        ? "Check!"
        : "Game in progress"
  });
}

function startGame(white, black, room) {
  const chess = new Chess();

  const game = {
    chess,
    players: { w: white, b: black },
    room
  };

  games.set(room, game);

  const whiteSocket = io.sockets.sockets.get(white);
  const blackSocket = io.sockets.sockets.get(black);

  if (!whiteSocket || !blackSocket) return;

  whiteSocket.join(room);
  blackSocket.join(room);

  whiteSocket.emit("gameStarted", {
    room,
    color: "w",
    opponent: "Opponent"
  });

  blackSocket.emit("gameStarted", {
    room,
    color: "b",
    opponent: "Opponent"
  });

  sendState(room);
}

io.on("connection", socket => {
  socket.emit("connected", {
    message: "Connected to Chess Arena"
  });

  socket.on("quickMatch", () => {
    if (waitingPlayer === socket.id) return;

    if (waitingPlayer &&
        io.sockets.sockets.has(waitingPlayer)) {

      const opponent = waitingPlayer;
      waitingPlayer = null;

      startGame(
        opponent,
        socket.id,
        "game-" + socket.id
      );

    } else {
      waitingPlayer = socket.id;
      socket.emit("searching");
    }
  });

  socket.on("cancelMatch", () => {
    if (waitingPlayer === socket.id) {
      waitingPlayer = null;
    }
  });

  socket.on("createPrivate", () => {
    const code = Math.random()
      .toString(36)
      .substring(2, 8)
      .toUpperCase();

    invitations.set(code, socket.id);

    socket.emit("privateCreated", { code });
  });

  socket.on("joinPrivate", ({ code } = {}) => {
    if (typeof code !== "string") return;

    code = code.trim().toUpperCase();

    const host = invitations.get(code);

    if (!host || host === socket.id ||
        !io.sockets.sockets.has(host)) {
      socket.emit("errorMessage", "Invalid or expired invitation.");
      return;
    }

    invitations.delete(code);

    startGame(host, socket.id, "private-" + code);
  });

  socket.on("makeMove", ({ room, from, to, promotion } = {}) => {
    const game = games.get(room);
    if (!game) return;

    const color = game.players.w === socket.id
      ? "w"
      : game.players.b === socket.id
        ? "b"
        : null;

    if (!color || game.chess.turn() !== color ||
        game.chess.game_over()) return;

    // Validate move using the authoritative chess engine.
    try {
      const move = game.chess.move({
        from,
        to,
        promotion: promotion || "q"
      });

      if (!move) return;

      sendState(room);
    } catch {
      socket.emit("errorMessage", "Illegal move.");
    }
  });

  socket.on("disconnect", () => {
    if (waitingPlayer === socket.id) {
      waitingPlayer = null;
    }

    for (const [code, host] of invitations) {
      if (host === socket.id) {
        invitations.delete(code);
      }
    }

    for (const [room, game] of games) {
      if (game.players.w === socket.id ||
          game.players.b === socket.id) {

        socket.to(room).emit("opponentDisconnected");
      }
    }
  });
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
  console.log(`Chess Arena running at http://localhost:${PORT}`);
});
