import express from "express";
import path from "path";
import { createServer } from "http";
import { Server } from "socket.io";
import { createServer as createViteServer } from "vite";
import { nanoid } from "nanoid";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { GoogleGenAI } from "@google/genai";

const ADMIN_EMAIL = "utsho066@gmail.com";

// AI Setup
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY!,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    }
  }
});

async function startServer() {
  const app = express();
  
  // Security Middlewares
  app.use(helmet({
    contentSecurityPolicy: false, // Disable for Vite dev
  }));
  app.use(express.json());

  // Rate Limiting
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100, // Limit each IP to 100 requests per windowMs
    message: "Too many requests from this IP, please try again after 15 minutes",
  });
  app.use("/api/", limiter);

  const httpServer = createServer(app);
  const io = new Server(httpServer, {
    cors: {
      origin: "*",
    },
  });

  const PORT = 3000;

  // Matching queues
  const mainQueue: { socketId: string; uid: string; interests: string[]; isStudent: boolean; mood?: string }[] = [];
  const practiceQueue: { socketId: string; uid: string }[] = [];
  const addaQueue: { socketId: string; uid: string }[] = [];
  const activeRooms = new Map<string, { users: { socketId: string; uid: string; isStudent: boolean }[]; startTime: number; gameState?: any }>();

  // AI Moderation Function
  async function moderateContent(text: string): Promise<{ isSafe: boolean; reason?: string }> {
    try {
      const response = await ai.models.generateContent({
        model: "gemini-3-flash-preview",
        contents: `Analyze this chat message for toxicity, NSFW content, harassment, or severe spam. 
        If it's safe, respond with JSON: {"isSafe": true}. 
        If unsafe, respond with JSON: {"isSafe": false, "reason": "toxicity/nsfw/spam"}.
        Message: "${text}"`,
        config: {
          responseMimeType: "application/json"
        }
      });
      const result = JSON.parse(response.text || '{"isSafe": true}');
      return result;
    } catch (error) {
      console.error("Moderation error:", error);
      return { isSafe: true }; // Fail safe (or strict depending on preference)
    }
  }

  // AI Icebreaker Function
  async function generateIcebreaker(interests: string[]): Promise<string> {
    try {
      const prompt = interests.length > 0 
        ? `Generate a short, friendly, Gen-Z style icebreaker question based on these interests: ${interests.join(", ")}.`
        : `Generate a random, fun, Gen-Z style icebreaker question for two strangers chatting.`;
      
      const response = await ai.models.generateContent({
        model: "gemini-3-flash-preview",
        contents: prompt
      });
      return response.text?.trim() || "What's on your mind?";
    } catch (error) {
      return "What's your favorite way to spend a weekend?";
    }
  }

  // AI Translation Function
  async function translateText(text: string, target: string): Promise<string> {
    try {
      const response = await ai.models.generateContent({
        model: "gemini-3-flash-preview",
        contents: `Translate this message to ${target}. Maintain the tone and slang if possible: "${text}"`
      });
      return response.text?.trim() || text;
    } catch (error) {
      return text;
    }
  }

  io.on("connection", (socket) => {
    console.log("User connected:", socket.id);

    socket.on("join_queue", (data: { uid?: string; interests: string[]; isStudent: boolean; isPracticeMode: boolean; mood?: string; isAddaMode?: boolean }) => {
      const uid = data.uid || `guest_${nanoid(8)}`;
      
      if (data.isAddaMode) {
        addaQueue.push({ socketId: socket.id, uid });
        checkForAddaMatch();
      } else if (data.isPracticeMode) {
        practiceQueue.push({ socketId: socket.id, uid });
        checkForPracticeMatch();
      } else {
        mainQueue.push({ 
          socketId: socket.id, 
          uid, 
          interests: data.interests || [], 
          isStudent: data.isStudent,
          mood: data.mood
        });
        checkForMainMatch();
      }
    });

    socket.on("leave_queue", () => {
      removeFromQueues(socket.id);
    });

    socket.on("send_message", async (data: { roomId: string; text: string; senderId: string; isSystem?: boolean }) => {
      if (!data.isSystem) {
        const mod = await moderateContent(data.text);
        if (!mod.isSafe) {
          socket.emit("message_flagged", { reason: mod.reason });
          return;
        }
      }

      io.to(data.roomId).emit("receive_message", {
        id: nanoid(),
        text: data.text,
        senderId: data.senderId,
        timestamp: Date.now(),
        isSystem: data.isSystem || false
      });
    });

    socket.on("request_icebreaker", async (data: { roomId: string; interests: string[] }) => {
      const icebreaker = await generateIcebreaker(data.interests);
      io.to(data.roomId).emit("receive_message", {
        id: nanoid(),
        text: `❄️ ICEBREAKER: ${icebreaker}`,
        senderId: "system",
        timestamp: Date.now(),
        isSystem: true
      });
    });

    socket.on("translate_message", async (data: { roomId: string; text: string; target: string }) => {
      const translated = await translateText(data.text, data.target);
      socket.emit("translation_result", { original: data.text, translated });
    });

    socket.on("game_action", (data: { roomId: string; action: any }) => {
      socket.to(data.roomId).emit("game_update", data.action);
    });

    socket.on("typing", (data: { roomId: string; isTyping: boolean }) => {
      socket.to(data.roomId).emit("user_typing", { isTyping: data.isTyping });
    });

    socket.on("skip_chat", (data: { roomId: string }) => {
      io.to(data.roomId).emit("chat_skipped");
      cleanupRoom(data.roomId);
    });

    socket.on("disconnect", () => {
      console.log("User disconnected:", socket.id);
      removeFromQueues(socket.id);
      // Logic to notify partner if in room
      for (const [roomId, room] of activeRooms.entries()) {
        if (room.users.some(u => u.socketId === socket.id)) {
          socket.to(roomId).emit("partner_disconnected");
          cleanupRoom(roomId);
        }
      }
    });

    // Helper functions
    function removeFromQueues(id: string) {
      const mainIdx = mainQueue.findIndex(u => u.socketId === id);
      if (mainIdx !== -1) mainQueue.splice(mainIdx, 1);
      
      const practiceIdx = practiceQueue.findIndex(u => u.socketId === id);
      if (practiceIdx !== -1) practiceQueue.splice(practiceIdx, 1);

      const addaIdx = addaQueue.findIndex(u => u.socketId === id);
      if (addaIdx !== -1) addaQueue.splice(addaIdx, 1);
    }

    function checkForPracticeMatch() {
      if (practiceQueue.length >= 2) {
        const u1 = practiceQueue.shift()!;
        const u2 = practiceQueue.shift()!;
        createRoom(u1, u2);
      }
    }

    function checkForAddaMatch() {
      if (addaQueue.length >= 2) {
        const u1 = addaQueue.shift()!;
        const u2 = addaQueue.shift()!;
        createRoom(u1, u2);
      }
    }

    function checkForMainMatch() {
      if (mainQueue.length >= 2) {
        // Improved matching: search for interest overlap
        for (let i = 0; i < mainQueue.length; i++) {
          for (let j = i + 1; j < mainQueue.length; j++) {
            const u1 = mainQueue[i];
            const u2 = mainQueue[j];
            
            // Check for student mode constraint
            if (u1.isStudent !== u2.isStudent) continue;

            const overlap = u1.interests.filter(item => u2.interests.includes(item));
            if (overlap.length > 0 || mainQueue.length > 10) {
              const user1 = mainQueue.splice(i, 1)[0];
              const user2 = mainQueue.splice(j - 1, 1)[0];
              createRoom(user1, user2);
              return;
            }
          }
        }
        
        // If no overlap and queue is small, wait. 
        // If queue grows too long (handled in loop), we just pair first two.
      }
    }

    function createRoom(u1: any, u2: any) {
      const roomId = `room_${nanoid()}`;
      activeRooms.set(roomId, { 
        users: [
          { socketId: u1.socketId, uid: u1.uid, isStudent: u1.isStudent },
          { socketId: u2.socketId, uid: u2.uid, isStudent: u2.isStudent }
        ], 
        startTime: Date.now() 
      });
      
      io.to(u1.socketId).socketsJoin(roomId);
      io.to(u2.socketId).socketsJoin(roomId);
      
      io.to(roomId).emit("match_found", { 
        roomId, 
        partner: {
          uid: u2.uid.startsWith("guest") ? "Guest Stranger" : "Verified User",
          isStudent: u2.isStudent,
          interests: u2.interests || []
        }
      });
    }

    function cleanupRoom(roomId: string) {
      const room = activeRooms.get(roomId);
      if (room) {
        room.users.forEach(u => {
          const s = io.sockets.sockets.get(u.socketId);
          if (s) s.leave(roomId);
        });
        activeRooms.delete(roomId);
      }
    }
  });

  // Vite middleware
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
