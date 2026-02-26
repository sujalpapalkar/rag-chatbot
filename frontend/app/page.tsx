'use client';

import { signIn, signOut, useSession } from 'next-auth/react';
import { useState, useRef, useEffect } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

// --- Types ---
interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  sources?: Source[];
}

interface Source {
  fileName: string;
  page?: number;
  text: string;
}

interface UploadedFile {
  id: string;
  name: string;
  status: string;
  uploadedAt: number;
}

export default function Home() {
  const { data: session } = useSession();
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [files, setFiles] = useState<UploadedFile[]>([]);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // NEW: State to track which PDF page is currently open inline
  const [activeCitation, setActiveCitation] = useState<{ fileName: string, page: number } | null>(null);

  useEffect(() => {
    if (session?.user) fetchFiles();
  }, [session]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);
  
  const handleDelete = async (fileId: string) => {
  if (!confirm("Are you sure?")) return;
  try {
    const res = await fetch(`http://localhost:5000/api/files/${fileId}`, {
      method: 'DELETE',
    });
    
    if (res.ok) {
      // Immediately refresh the list from the database
      fetchFiles(); 
      // Clear any open citations if that file was deleted
      setActiveCitation(null);
    }
  } catch (err) {
    console.error("Delete failed:", err);
  }
};

  const fetchFiles = async () => {
    try {
      const userId = (session?.user as any)?.id || 'anonymous';
      const res = await fetch(`http://localhost:5000/api/files/${userId}`);
      const data = await res.json();
      setFiles(data.files || []);
    } catch (err) { console.error('Failed to fetch files:', err); }
  };

  // Update Lines 64-72
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const formData = new FormData();
    formData.append('file', file);
    formData.append('userId', (session?.user as any)?.id || 'anonymous');
    
    setFiles(prev => [...prev, { id: 'temp', name: file.name, status: 'processing', uploadedAt: Date.now() }]);
    
    try {
      const res = await fetch('http://localhost:5000/api/upload', { method: 'POST', body: formData });
      const data = await res.json();
      
      if (data.message === "Already exists") {
        alert("This file is already in your library.");
      }
      
      fetchFiles(); // Refresh to sync with DB and remove 'temp'
    } catch (err) { 
      console.error('Upload failed:', err); 
      fetchFiles();
    }
  };

  // NEW: Toggle the inline viewer for a specific page
  const handleCitationClick = (fileName: string, page?: number) => {
    if (!page) return;
    setActiveCitation(prev => 
      prev?.fileName === fileName && prev?.page === page ? null : { fileName, page }
    );
  };

  const handleSendMessage = async () => {
    if (!input.trim() || isLoading) return;
    const assistantMsgId = Date.now().toString();
    setMessages(prev => [...prev, { id: Date.now().toString(), role: 'user', content: input }, { id: assistantMsgId, role: 'assistant', content: '', sources: [] }]);
    setInput('');
    setIsLoading(true);
    try {
      const res = await fetch('http://localhost:5000/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: input, userId: (session?.user as any)?.id || 'anonymous' }),
      });
      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader?.read()!;
        if (done) break;
        const chunk = decoder.decode(value);
        const lines = chunk.split('\n');
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          try {
            const data = JSON.parse(line.slice(6));
            if (data.content) setMessages(prev => prev.map(m => m.id === assistantMsgId ? { ...m, content: m.content + data.content } : m));
            if (data.sources) setMessages(prev => prev.map(m => m.id === assistantMsgId ? { ...m, sources: data.sources } : m));
          } catch (e) {}
        }
      }
    } catch (err) { console.error(err); } finally { setIsLoading(false); }
  };

  if (!session) return (
    <div className="h-screen flex items-center justify-center bg-gray-900">
      <button onClick={() => signIn('google')} className="bg-blue-600 px-8 py-3 rounded-xl font-bold">Sign in with Google</button>
    </div>
  );

  return (
    <div className="flex h-screen bg-gray-900 text-white font-sans">
      <aside className="w-80 bg-gray-800 border-r border-gray-700 p-4 flex flex-col">
        <h2 className="text-xl font-bold mb-6">Multi-Modal Library 🧠</h2>
        <button onClick={() => fileInputRef.current?.click()} className="bg-blue-600 p-3 rounded-lg mb-4 font-bold">+ Add Research Paper</button>
        <input ref={fileInputRef} type="file" onChange={handleFileUpload} className="hidden" accept=".pdf" />
        <div className="flex-1 overflow-y-auto space-y-2">
  {files.map(f => (
    <div key={f.id} className="group p-3 bg-gray-700/50 rounded-xl border border-gray-600 relative transition-all hover:border-gray-500">
      <div className="flex justify-between items-start">
        <div className="truncate text-sm font-medium pr-6 text-gray-200">{f.name}</div>
        {/* DELETE BUTTON: Visible on hover */}
        <button 
          onClick={() => handleDelete(f.id)}
          className="opacity-0 group-hover:opacity-100 absolute top-3 right-3 text-gray-400 hover:text-red-500 transition-all text-sm"
          title="Delete file"
        >
          🗑️
        </button>
      </div>
      
      <div className="text-[10px] mt-1 uppercase font-bold">
        {f.status === 'processing' ? (
          <span className="text-yellow-500 animate-pulse flex items-center gap-1">
            ⚡️ Processing...
          </span>
        ) : f.status === 'ready' ? (
          <span className="text-green-400 flex items-center gap-1">
            ✅ Ready
          </span>
        ) : (
          <span className="text-red-400">❌ Error</span>
        )}
      </div>
    </div>
  ))}
</div>
      </aside>

      <main className="flex-1 flex flex-col overflow-hidden">
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {messages.map(m => (
            <div key={m.id} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <div className={`max-w-[90%] rounded-2xl p-5 ${m.role === 'user' ? 'bg-blue-600' : 'bg-gray-800 border border-gray-700'}`}>
                <article className="prose prose-sm md:prose-base max-w-none dark:prose-invert text-gray-200">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{m.content}</ReactMarkdown>
                </article>
                
                {m.sources && m.sources.length > 0 && (
                  <div className="mt-4 pt-4 border-t border-gray-700">
                    <p className="text-[10px] uppercase text-gray-500 font-bold mb-2">Citations</p>
                    <div className="flex flex-wrap gap-2">
                      {m.sources.map((s, i) => (
                        <button 
                          key={i} 
                          onClick={() => handleCitationClick(s.fileName, s.page)}
                          className={`px-2 py-1 rounded text-[11px] border transition-all ${
                            activeCitation?.page === s.page && activeCitation?.fileName === s.fileName
                            ? 'bg-blue-600 border-blue-400 text-white' 
                            : 'bg-gray-900 border-gray-600 text-blue-300 hover:border-blue-500'
                          }`}
                        >
                          📄 Page {s.page}
                        </button>
                      ))}
                    </div>

                    {/* NEW: THE INLINE PDF VIEWER */}
                    {activeCitation && m.sources.some(s => s.page === activeCitation.page && s.fileName === activeCitation.fileName) && (
                      <div className="mt-4 rounded-lg border border-gray-700 overflow-hidden animate-in fade-in slide-in-from-top-2">
                        <div className="bg-gray-900 p-2 text-[10px] flex justify-between items-center border-b border-gray-700">
                          <span className="font-bold text-gray-400 uppercase">Reference Viewer: Page {activeCitation.page}</span>
                          <button onClick={() => setActiveCitation(null)} className="hover:text-white">✕ Close</button>
                        </div>
                        <iframe
                          src={`http://localhost:5000/uploads/${activeCitation.fileName}#page=${activeCitation.page}&toolbar=0&navpanes=0`}
                          className="w-full h-[600px] bg-white"
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          ))}
          <div ref={messagesEndRef} />
        </div>
        <div className="p-6 bg-gray-900 border-t border-gray-800">
          <div className="max-w-4xl mx-auto flex gap-3">
            <input value={input} onChange={e => setInput(e.target.value)} onKeyDown={e => e.key === 'Enter' && handleSendMessage()} placeholder="Ask about your documents..." className="flex-1 bg-gray-800 border border-gray-700 rounded-xl px-4 py-3 outline-none" />
            <button onClick={handleSendMessage} disabled={isLoading} className="bg-blue-600 px-8 rounded-xl font-bold">Send</button>
          </div>
        </div>
      </main>
    </div>
  );
}