import { motion } from "framer-motion";

interface Props {
  commands: string[];
  onStart: () => void;
}

export default function CommandPreview({ commands, onStart }: Props) {
  return (
    <motion.div
      className="w-full max-w-lg bg-gray-900 rounded-2xl shadow-lg p-6 flex flex-col gap-4"
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
    >
      <h2 className="text-xl font-bold">📋 Scenario Setup Commands</h2>
      <pre className="bg-black text-green-400 p-3 rounded-lg overflow-x-auto">
        {commands.join("\n")}
      </pre>
      <button
        onClick={onStart}
        className="bg-green-600 hover:bg-green-500 transition rounded-lg py-2 font-bold"
      >
        Start Terminal
      </button>
    </motion.div>
  );
}
