import { useState } from "react";
import { motion } from "framer-motion";
import ScenarioForm from "./components/ScenarioForm";
import Terminal from "./components/Terminal";
import Header from "./components/Header";
import { ToastContainer } from "react-toastify";
import "react-toastify/dist/ReactToastify.css";

function App() {
  const [sessionId, setSessionId] = useState<string | null>(null);

  return (
    <>
      <div className="min-h-screen bg-gray-950 text-gray-100 flex flex-col items-center p-6">
        <motion.div
          className="w-full max-w-4xl flex flex-col gap-6"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
        >
          <Header />
          {!sessionId ? (
            <ScenarioForm onStart={(id) => setSessionId(id)} />
          ) : (
            <Terminal sessionId={sessionId} />
          )}
        </motion.div>
      </div>
      <ToastContainer position="top-right" autoClose={3000} />
    </>
  );
}

export default App;
