import { motion } from "framer-motion";

export default function Header() {
  return (
    <motion.header
      className="text-center py-6"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
    >
      <h1 className="text-4xl font-bold text-green-400">GitGuru - Mess Up, Learn Up</h1>
      <p className="text-gray-400 mt-2">
        Practice Git commands safely in an interactive terminal.
      </p>
    </motion.header>
  );
}
