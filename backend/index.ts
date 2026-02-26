import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import multer from 'multer';
import mongoose, { Schema, model, connect } from 'mongoose';
import { Pinecone } from '@pinecone-database/pinecone';
import { GoogleGenerativeAI } from '@google/generative-ai';
import fs from 'fs';
import path from 'path';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

dotenv.config();
const PORT = process.env.PORT || 5000;

const app = express();
app.use(cors());
app.use(express.json());
app.use('/uploads', express.static(path.join(process.cwd(), 'uploads')));

// ============================================
// CLIENTS
// ============================================
const genAI = new GoogleGenerativeAI(process.env.GOOGLE_GENERATIVE_AI_API_KEY!);
const pinecone = new Pinecone({ apiKey: process.env.PINECONE_API_KEY! });
const index = pinecone.index(process.env.PINECONE_INDEX!);

// ============================================
// DATABASE
// ============================================
interface IFile {
  userId: string;
  fileName: string;
  filePath: string;
  status: string;
  uploadedAt: number;
  chunkCount?: number;
  vectorCount?: number;
  processingError?: string;
}

await connect(process.env.MONGODB_URI!);

const FileModel = model<IFile>(
  'File',
  new Schema({
    userId: String,
    fileName: String,
    filePath: String,
    status: { type: String, default: 'processing' },
    uploadedAt: { type: Number, default: () => Date.now() },
    chunkCount: Number,
    vectorCount: Number,
    processingError: String,
  })
);

// ============================================
// PDF TEXT EXTRACTION
// ============================================
async function extractText(filePath: string) {
  console.log('📄 Extracting PDF text with pdfjs-dist...');

  const data = new Uint8Array(fs.readFileSync(filePath));

  const pdf = await pdfjsLib.getDocument({ data }).promise;

  let fullText = '';

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const content = await page.getTextContent();

    const pageText = content.items
      .map((item: any) => item.str)
      .join(' ');

    fullText += pageText + '\n';
  }

  return {
    text: fullText.trim(),
    pages: pdf.numPages,
  };
}




// ============================================
// EMBEDDINGS (GOOGLE)
// ============================================
async function generateEmbedding(text: string): Promise<number[]> {
  const model = genAI.getGenerativeModel({
    model: 'models/embedding-001',
  });

  const result = await model.embedContent({
    content: {
      parts: [{ text: text.slice(0, 8000) }],
    },
  });

  return result.embedding.values;
}


// ============================================
// FILE UPLOAD
// ============================================
const upload = multer({ dest: 'uploads/' }).single('file');

app.post('/api/upload', (req, res) => {
  upload(req, res, async (err) => {
    if (err || !req.file) {
      return res.status(400).json({ error: 'Upload failed' });
    }

    const userId = req.body.userId || 'anonymous';

    const file = await FileModel.create({
      userId,
      fileName: req.file.originalname,
      filePath: req.file.path,
      status: 'processing',
    });

    res.json({ success: true, fileId: file._id });

    // ================= BACKGROUND PROCESS =================
    (async () => {
      try {
        const { text, pages } = await extractText(file.filePath);
        const cleanText = text.replace(/\s+/g, ' ').trim();

        const CHUNK_SIZE = 1000;
        const OVERLAP = 200;

        let start = 0;
        let chunkIndex = 0;
        let totalChunks = 0;
        let totalVectors = 0;
        let batch: any[] = [];

        while (start < cleanText.length) {
          let end = Math.min(start + CHUNK_SIZE, cleanText.length);
          const chunk = cleanText.slice(start, end).trim();

          if (chunk.length >= 100) {
            totalChunks++;
            const embedding = await generateEmbedding(chunk);

            batch.push({
              id: `${file._id}_chunk_${chunkIndex}`,
              values: embedding,
              metadata: {
                text: chunk.slice(0, 40000),
                userId,
                fileId: file._id.toString(),
                fileName: file.fileName,
                page: Math.floor((start / cleanText.length) * pages) + 1,
                chunkIndex,
              },
            });

            chunkIndex++;

            if (batch.length === 5) {
              await index.upsert(batch);
              totalVectors += batch.length;
              batch = [];

              await FileModel.findByIdAndUpdate(file._id, {
                chunkCount: totalChunks,
                vectorCount: totalVectors,
              });

              await new Promise((r) => setTimeout(r, 3000));
            }

            await new Promise((r) => setTimeout(r, 500));
          }

          start = end - OVERLAP;
          if (start < 0) start = end;
        }

        if (batch.length > 0) {
          await index.upsert(batch);
          totalVectors += batch.length;
        }

        await FileModel.findByIdAndUpdate(file._id, {
          status: 'ready',
          chunkCount: totalChunks,
          vectorCount: totalVectors,
        });

        console.log(`✅ Processed ${file.fileName}`);
      } catch (e: any) {
        console.error('❌ PDF Processing Error:', e.message);
        await FileModel.findByIdAndUpdate(file._id, {
          status: 'error',
          processingError: e.message,
        });
      }
    })();
  });
});

// ============================================
// CHAT
// ============================================
app.post('/api/chat', async (req, res) => {
  const { message, userId } = req.body;
  if (!message || !userId) {
    return res.status(400).json({ error: 'Missing fields' });
  }

  const queryEmbedding = await generateEmbedding(message);

  const result = await index.query({
    vector: queryEmbedding,
    topK: 10,
    filter: { userId: { $eq: userId } },
    includeMetadata: true,
  });

  const sources = result.matches
    .filter((m) => (m.score || 0) >= 0.7)
    .slice(0, 5);

  const context = sources
    .map(
      (s, i) =>
        `[Source ${i + 1}: ${s.metadata?.fileName}, Page ${s.metadata?.page}]\n${s.metadata?.text}`
    )
    .join('\n\n');

  const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });

  const response = await model.generateContent(
    `Context:\n${context}\n\nQuestion: ${message}\nAnswer using the context and cite sources.`
  );

  res.json({
    answer: response.response.text(),
    sources: sources.map((s) => ({
      fileName: s.metadata?.fileName,
      page: s.metadata?.page,
      score: s.score,
    })),
  });
});

// ============================================
// HEALTH
// ============================================
app.get('/api/health', async (_req, res) => {
  const stats = await index.describeIndexStats();
  res.json({
    status: 'ok',
    vectors: stats.totalRecordCount,
    dimension: stats.dimension,
  });
});

// ============================================
// START SERVER
// ============================================
app.listen(PORT, () => {
  console.log(`
╔════════════════════════════════════════╗
║   🚀 RAG Server Running                ║
║   📍 Port: ${PORT}                      ║
║   📄 PDF Parse: ESM Safe               ║
║   🧠 Gemini + Pinecone                 ║
╚════════════════════════════════════════╝
`);
});
