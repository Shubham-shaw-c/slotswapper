import express from "express";
import mongoose from "mongoose";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import path from "path";
import { fileURLToPath } from "url";

dotenv.config();

const app = express();
app.use(express.json());

// Serve static files (HTML, CSS, JS)
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
app.use(express.static(path.join(__dirname, "public")));

// ✅ Connect MongoDB
mongoose
  .connect(process.env.MONGO_URI)
  .then(() => console.log("✅ MongoDB Connected"))
  .catch((err) => console.error("❌ MongoDB Error:", err));

// ======================= MODELS ==========================
const userSchema = new mongoose.Schema({
  name: String,
  email: { type: String, unique: true },
  password: String,
});
const User = mongoose.model("User", userSchema);

const eventSchema = new mongoose.Schema({
  title: String,
  startTime: String,
  endTime: String,
  status: {
    type: String,
    enum: ["BUSY", "SWAPPABLE", "SWAP_PENDING"],
    default: "BUSY",
  },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
});
const Event = mongoose.model("Event", eventSchema);

const swapRequestSchema = new mongoose.Schema({
  mySlotId: { type: mongoose.Schema.Types.ObjectId, ref: "Event" },
  theirSlotId: { type: mongoose.Schema.Types.ObjectId, ref: "Event" },
  fromUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  toUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  status: { type: String, enum: ["PENDING", "ACCEPTED", "REJECTED"], default: "PENDING" },
});
const SwapRequest = mongoose.model("SwapRequest", swapRequestSchema);

// ======================= MIDDLEWARE ==========================
function auth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer "))
    return res.status(401).json({ message: "No token" });

  try {
    const token = authHeader.split(" ")[1];
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.userId = decoded.id;
    next();
  } catch {
    return res.status(401).json({ message: "Invalid token" });
  }
}

// ======================= AUTH ==========================
app.post("/api/signup", async (req, res) => {
  try {
    const { name, email, password } = req.body;
    if (!name || !email || !password)
      return res.status(400).json({ message: "All fields required" });

    const exists = await User.findOne({ email });
    if (exists) return res.status(400).json({ message: "Email already registered" });

    const hashed = await bcrypt.hash(password, 10);
    const user = await User.create({ name, email, password: hashed });

    const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: "1h" });
    res.json({ token });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const { email, password } = req.body;
    const user = await User.findOne({ email });
    if (!user) return res.status(400).json({ message: "User not found" });

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) return res.status(400).json({ message: "Invalid password" });

    const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: "1h" });
    res.json({ token });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ======================= EVENTS ==========================
app.post("/api/events", auth, async (req, res) => {
  try {
    const { title, startTime, endTime } = req.body;
    const event = await Event.create({
      title,
      startTime,
      endTime,
      userId: req.userId,
    });
    res.json(event);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.get("/api/events/mine", auth, async (req, res) => {
  const events = await Event.find({ userId: req.userId }).sort({ startTime: 1 });
  res.json(events);
});

app.patch("/api/events/:id", auth, async (req, res) => {
  const event = await Event.findOneAndUpdate(
    { _id: req.params.id, userId: req.userId },
    { status: req.body.status },
    { new: true }
  );
  if (!event) return res.status(404).json({ message: "Event not found" });
  res.json(event);
});

// ======================= SWAPPABLE EVENTS ==========================
app.get("/api/events/swappable", auth, async (req, res) => {
  const events = await Event.find({
    status: "SWAPPABLE",
    userId: { $ne: req.userId },
  }).populate("userId", "name email");
  res.json(events);
});

// ======================= SWAP REQUEST ==========================
app.post("/api/swaps/request", auth, async (req, res) => {
  try {
    const { mySlotId, theirSlotId } = req.body;

    const mySlot = await Event.findOne({ _id: mySlotId, userId: req.userId });
    const theirSlot = await Event.findOne({ _id: theirSlotId });

    if (!mySlot || !theirSlot) return res.status(400).json({ message: "Invalid slots" });
    if (mySlot.status !== "SWAPPABLE" || theirSlot.status !== "SWAPPABLE")
      return res.status(400).json({ message: "Slots not swappable" });

    await Event.updateMany(
      { _id: { $in: [mySlotId, theirSlotId] } },
      { status: "SWAP_PENDING" }
    );

    const reqDoc = await SwapRequest.create({
      mySlotId,
      theirSlotId,
      fromUserId: req.userId,
      toUserId: theirSlot.userId,
    });

    res.json(reqDoc);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ======================= SWAP RESPONSE ==========================
app.post("/api/swaps/respond", auth, async (req, res) => {
  try {
    const { requestId, accept } = req.body;

    const swap = await SwapRequest.findById(requestId)
      .populate("mySlotId")
      .populate("theirSlotId");

    if (!swap) return res.status(404).json({ message: "Request not found" });
    if (String(swap.toUserId) !== String(req.userId))
      return res.status(403).json({ message: "Not authorized" });

    if (accept) {
      swap.status = "ACCEPTED";
      await swap.save();

      const mySlot = swap.mySlotId;
      const theirSlot = swap.theirSlotId;
      const tempUser = mySlot.userId;
      mySlot.userId = theirSlot.userId;
      theirSlot.userId = tempUser;

      mySlot.status = theirSlot.status = "BUSY";
      await mySlot.save();
      await theirSlot.save();
    } else {
      swap.status = "REJECTED";
      await swap.save();
      await Event.updateMany(
        { _id: { $in: [swap.mySlotId._id, swap.theirSlotId._id] } },
        { status: "SWAPPABLE" }
      );
    }

    res.json({ message: "Response processed" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ======================= NOTIFICATIONS ==========================
app.get("/api/swaps/notifications", auth, async (req, res) => {
  try {
    const incoming = await SwapRequest.find({ toUserId: req.userId })
      .populate("mySlotId")
      .populate("theirSlotId")
      .populate("fromUserId", "name");
    const outgoing = await SwapRequest.find({ fromUserId: req.userId })
      .populate("mySlotId")
      .populate("theirSlotId")
      .populate("toUserId", "name");
    res.json({ incoming, outgoing });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});


// ======================= SERVER ==========================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server running on http://localhost:${PORT}`));