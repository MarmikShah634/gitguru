import { useState } from "react";
import axios from "axios";
import { motion } from "framer-motion";
import { toast } from "react-toastify";

interface Props {
  onStart: (sessionId: string) => void;
}

export default function ScenarioForm({ onStart }: Props) {
  const [description, setDescription] = useState("");
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    try {
      const res = await axios.post("http://localhost:3000/scenario", {
        description,
      });
      onStart(res.data.sessionId);
    } catch (err: any) {
      // Improved error messaging for user
      const errorMsg = err.response?.data?.error || "Something went wrong";
      let userFriendlyMsg = errorMsg;

      if (
        errorMsg === "AI setup commands must start with 'git '" ||
        errorMsg.includes("AI setup commands must start with 'git '")
      ) {
        userFriendlyMsg =
          "Sorry, this scenario cannot be reproduced with Git commands only.";
      } else if (
        errorMsg === "Scenario cannot be reproduced with git commands only." ||
        errorMsg.includes("Scenario cannot be reproduced with git commands only.")
      ) {
        userFriendlyMsg =
          "Sorry, this scenario cannot be reproduced with Git commands only.";
      } else if (
        errorMsg === "AI JSON missing commands array" ||
        errorMsg.includes("AI JSON missing commands array")
      ) {
        userFriendlyMsg =
          "Sorry, the AI could not generate setup commands for this scenario.";
      }

      toast.error(userFriendlyMsg);
    } finally {
      setLoading(false);
    }
  }

  return (
    <motion.form
      onSubmit={handleSubmit}
      className="flex flex-col gap-4 bg-gray-900 rounded-2xl shadow-lg p-6"
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
    >
      <textarea
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        placeholder="Describe a Git scenario (e.g. merge conflict, undo commit)..."
        className="w-full h-32 bg-black text-green-400 border border-green-500 rounded-md p-3 resize-none focus:outline-none focus:ring-2 focus:ring-green-600"
      />
      <button
        type="submit"
        disabled={loading}
        className="bg-green-600 hover:bg-green-700 disabled:bg-gray-700 text-white font-semibold py-2 px-4 rounded-md transition-colors"
      >
        {loading ? "Setting up..." : "Start Practice"}
      </button>
    </motion.form>
  );
}