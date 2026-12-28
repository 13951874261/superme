const { fetchUrlContent } = require('./webFetcher');

const CAMBRIDGE_BASES = {
  'english-chinese-simplified': 'https://dictionary.cambridge.org/dictionary/english-chinese-simplified',
  english: 'https://dictionary.cambridge.org/dictionary/english',
};
/** @deprecated use CAMBRIDGE_BASES['english-chinese-simplified'] */
const CAMBRIDGE_BASE = CAMBRIDGE_BASES['english-chinese-simplified'];

function isSingleEnglishWord(value) {
  return /^[A-Za-z]+(?:[-'][A-Za-z]+)*$/.test(String(value || '').trim());
}

function resolveCambridgeEdition(edition) {
  const key = String(edition || 'english-chinese-simplified').trim();
  return CAMBRIDGE_BASES[key] ? key : 'english-chinese-simplified';
}

function cambridgeBaseUrl(edition) {
  return CAMBRIDGE_BASES[resolveCambridgeEdition(edition)];
}

function isJunkEnglishExampleLine(line) {
  const text = String(line || '').trim();
  if (!text) return true;
  if (/^see more results/i.test(text)) return true;
  if (/^you can also find related/i.test(text)) return true;
  if (/^add to word list/i.test(text)) return true;
  if (/^smart vocabulary:/i.test(text)) return true;
  if (/^definition of\b/i.test(text)) return true;
  if (/^translation of\b/i.test(text)) return true;
  if (/^browse\b/i.test(text)) return true;
  if (/^from the cambridge english corpus$/i.test(text)) return true;
  // Topic labels / nav crumbs without sentence punctuation
  if (!/[.!?…]/.test(text) && text.split(/\s+/).length <= 4 && !/\bbug\b/i.test(text)) return true;
  return false;
}

/**
 * Clean markdown: remove URLs but preserve labels like (MOOD), [C], [U]
 */
function cleanMarkdown(value) {
  let text = String(value || '');

  // Step 1: Remove [content](url) patterns - extract content only
  text = text.replace(/\[([^\[\]]*)\]\([^)]+\)/g, '$1');
  text = text.replace(/\[\[([^\[\]]*)\]\]\([^)]+\)/g, '[$1]');

  // Step 2: Remove ONLY URLs in parentheses, NOT labels like (MOOD) or (INSTRUMENT)
  text = text.replace(/\((https?:\/\/[^)]+)\)/g, '');

  // Step 3: Remove backslashes only (preserve brackets for grammar tags)
  text = text.replace(/\\/g, '');

  // Step 4: Clean up markdown artifacts
  return text
    .replace(/[*_`#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitEnglishChinese(value) {
  const text = cleanMarkdown(value);
  const index = text.search(/[\u3400-\u9fff]/);
  if (index < 0) return { en: text, zh: '' };
  return { en: text.slice(0, index).trim(), zh: text.slice(index).trim() };
}

function normalizeComparable(value) {
  return cleanMarkdown(String(value || '')).toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, '');
}

function unique(items, key = (item) => JSON.stringify(item)) {
  const seen = new Set();
  return items.filter((item) => {
    const id = key(item);
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** Full-line IPA, including syllable dots and /ipa/us glued suffixes. */
function isPhoneticLine(value) {
  return /^\/[^/\n]+\/(?:\s*(?:us|uk))?$/i.test(String(value || '').trim());
}

/**
 * Dictionary metadata that must never appear as an example sentence:
 * - single CEFR: B2
 * - comma-separated CEFR lists: B2,C1,C2,B2
 * - grammar codes after cleanMarkdown: C[ T ], [U], T, I
 */
function isMetadataResidueLine(value) {
  const line = String(value || '').trim();
  if (!line) return false;
  if (/^(A1|A2|B1|B2|C1|C2)$/i.test(line)) return true;
  if (/^(?:A1|A2|B1|B2|C1|C2)(?:\s*,\s*(?:A1|A2|B1|B2|C1|C2))+$/i.test(line)) return true;
  if (/^\[?\s*[CTUI]\s*(?:,\s*[A-Z]+)*\s*\]?\s*$/i.test(line)) return true;
  if (/^[CTUI]\s*\[[^\]]*\]\s*$/i.test(line)) return true;
  return false;
}

function englishLetterCount(value) {
  return (String(value || '').match(/[A-Za-z]/g) || []).length;
}

/** Sentence contains an IPA-like /.../ span (not a full-line phonetic). */
function containsInlinePhonetic(value) {
  return /\/[^/\s\n]{2,80}\//.test(String(value || ''));
}

function isAdmissibleExampleEnglish(value) {
  const en = String(value || '').trim();
  if (!en) return false;
  if (isMetadataResidueLine(en)) return false;
  if (isPhoneticLine(en) || containsInlinePhonetic(en)) return false;
  return englishLetterCount(en) > 25;
}

function sanitizeExampleSentences(examples) {
  return (Array.isArray(examples) ? examples : []).filter((item) => {
    const en = typeof item === 'string' ? item : (item?.en || '');
    return isAdmissibleExampleEnglish(en);
  });
}

/** Instant-preview fake collocations like "key demonstrate" / "深度xxx" — never show as real data. */
function isInstantTemplateCollocation(item, word) {
  const text = String(item || '').trim();
  const w = String(word || '').trim();
  if (!text) return true;
  if (!w) return false;
  const escaped = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `^(?:key|apply)\\s+${escaped}$|^${escaped}\\s+strategy$|^(?:深度|理解)${escaped}$`,
    'i'
  ).test(text);
}

function extractCambridgeExamplesSection(markdown, word) {
  const text = String(markdown || '');
  const start = text.match(/^##\s+Examples of\b[^\n]*$/im);
  if (!start || start.index == null) return [];

  const afterHeading = text.slice(start.index + start[0].length);
  const nextSection = afterHeading.search(/^##\s+(?!Examples of\b)/im);
  const section = nextSection >= 0 ? afterHeading.slice(0, nextSection) : afterHeading;

  const normalizedWord = String(word || '').trim().toLowerCase();
  return unique(
    section
      .split('\n')
      .map(splitEnglishChinese)
      .filter(({ en }) => {
        const normalized = en.toLowerCase();
        return en
          && /[a-z]/i.test(en)
          && normalized !== normalizedWord
          && !/^from the (?:cambridge english corpus|hansard archive|europarl parallel corpus)/i.test(en)
          && !/^example from the hansard archive/i.test(en)
          && !/^these examples are from corpora and from sources on the web/i.test(en)
          && !/\b(?:parliamentary information licensed|wikipedia)\b/i.test(en)
          && isAdmissibleExampleEnglish(en);
      }),
    ({ en }) => normalizeComparable(en)
  );
}

/**
 * Parse a single sense block
 * Handles both structured (### headings) and flat structures
 */
function parseSense(block, fallbackWord, edition = 'english-chinese-simplified') {
  const isEnglishEdition = resolveCambridgeEdition(edition) === 'english';
  const rawLines = block.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const heading = cleanMarkdown(rawLines.shift() || '');

  // Parse heading to extract POS and label
  // Handles: "vibenoun (MOOD)", "noun U", "vibe noun (MOOD)", "noun[[ U ]]"
  const posWords = ['phrasal verb', 'modal verb', 'adjective', 'adverb', 'noun', 'verb', 'pronoun', 'preposition', 'conjunction', 'exclamation', 'determiner'];
  let partOfSpeech = '';
  let label = '';
  let explicitHeadword = '';

  for (const p of posWords) {
    const pEscaped = p.replace(/\s/g, '\\\\s');

    // Pattern 1: word + POS + label (e.g., "vibe noun (MOOD)")
    const r1 = new RegExp(`^(.+?)\\s+${pEscaped}(?:\\s*\\[([^\\]]+)\\]|(?:\\s*\\(([^)]+)\\)))?$`, 'i');
    const m1 = heading.match(r1);
    if (m1 && m1[1]) {
      explicitHeadword = m1[1].trim();
      partOfSpeech = p.toLowerCase();
      label = m1[2] || m1[3] || '';
      break;
    }

    // Pattern 2: POS + label (e.g., "noun U", "noun C")
    const r2 = new RegExp(`^${pEscaped}(?:\\s*\\[([^\\]]+)\\]|(?:\\s*\\(([^)]+)\\)))?$`, 'i');
    const m2 = heading.match(r2);
    if (m2) {
      partOfSpeech = p.toLowerCase();
      label = m2[1] || m2[2] || '';
      break;
    }

    // Pattern 3: merged word+POS (e.g., "vibenoun (MOOD)")
    // Use negative lookahead to ensure we don't match words that already contain the POS
    const r3 = new RegExp(`^(.+?)${pEscaped}(?![a-z])(?:\\s*\\[([^\\]]+)\\]|(?:\\s*\\(([^)]+)\\)))?$`, 'i');
    const m3 = heading.match(r3);
    if (m3 && m3[1] && m3[1].length > 0) {
      explicitHeadword = m3[1].trim();
      partOfSpeech = p.toLowerCase();
      label = m3[2] || m3[3] || '';
      break;
    }
  }

  const lines = rawLines.map(cleanMarkdown)
    .map((line) => line.replace(/^(?:Add to word list)+/i, '').replace(/Add to word listAdd to word list/gi, '').trim())
    .filter(Boolean);

  // If partOfSpeech not found from heading, try to extract from body lines
  // This handles flat structures like "mud" where POS is in a body line
  if (!partOfSpeech) {
    // Check common POS first (noun, verb, adjective, adverb) before complex ones
    const posPriority = ['verb', 'noun', 'adjective', 'adverb', 'pronoun', 'preposition', 'conjunction', 'exclamation', 'determiner', 'modal verb', 'phrasal verb'];
    for (const p of posPriority) {
      const pEscaped = p.replace(/\s/g, '\\\\s');
      const posInBody = lines.find((line) => new RegExp(`^${pEscaped}(?:\\s*\\[.*)?$`, 'i').test(line));
      if (posInBody) {
        partOfSpeech = p.toLowerCase();
        // Also extract label if present
        const m = posInBody.match(new RegExp(`^${pEscaped}\\s*\\[([^\\]]+)\\]`, 'i'));
        if (m) {
          // Clean up label: remove any leading/trailing brackets, spaces
          label = m[1].trim().replace(/^\[+|\]+$/g, '').trim();
        }
        break;
      }
    }
  }

  // 版权行只影响 copyrightMatch 的提取，不再截断 lines —— 允许 ## Examples of 段落进入解析
  const inflectionLabel = '(?:plural|singular|past tense|past participle|present participle|third person singular|comparative|superlative)';
  
  // Extract grammar tags [C], [U], [plural], etc.
  const grammar = unique(lines.flatMap((line) => {
    const matches = Array.from(line.matchAll(new RegExp(`\\[\\s*([CU]|${inflectionLabel})\\s*\\]`, 'gi')), (m) => m[1]);
    return matches;
  }));

  // Extract register (formal, informal, etc.)
  const registerPattern = '(formal|informal|literary|slang|old-fashioned|approving|disapproving)';
  const registerLinePattern = new RegExp(`(?:^|[\\s\\[\\]])(${registerPattern})(?:\\s+(?:uk|us))?\\s*$`, 'i');
  const registerLine = lines.find((line) => {
    const match = line.match(registerLinePattern);
    return !!match;
  });
  const register = registerLine?.match(registerLinePattern)?.[1] || '';
  
  // Extract CEFR level
  const level = lines.find((line) => /^(A1|A2|B1|B2|C1|C2)$/i.test(line)) || '';

  // Build metadata set for skipping
  const metadataIndexes = new Set();
  lines.forEach((line, index) => {
    if (line === registerLine || /^(A1|A2|B1|B2|C1|C2)$/i.test(line) 
        || new RegExp(`\\[\\s*(?:[CU]|${inflectionLabel})\\s*\\]`, 'i').test(line)) {
      metadataIndexes.add(index);
    }
  });

  // Find definition lines - skip phonetics, audio messages, etc.
  const isNonDefinitionLine = (line) => {
    const l = line.toLowerCase();
    return /^(uk|us|add to word list|idioms?|noun|verb|adjective|adverb|pronoun|preposition|conjunction|exclamation|determiner|modal verb|phrasal verb)(?:\s*\/.+\/)?$/i.test(line)
      || new RegExp(`^${registerPattern}(?:\\s+(?:uk|us))?$`, 'i').test(line)
      || isPhoneticLine(line)
      || l.startsWith('your browser')
      || l === 'add to word listadd to word list';
  };

  // Find definition index
  let definitionIndex = lines.findIndex((line, index) =>
    !metadataIndexes.has(index)
    && !/^Add to word list$/i.test(line)
    && !isNonDefinitionLine(line)
    && /[A-Za-z]/.test(line)
  );

  let definitionEn = '';
  let translationZh = '';

  if (definitionIndex >= 0) {
    const defLine = lines[definitionIndex];
    const zhMatch = defLine.match(/[\u3400-\u9fff]/);
    if (zhMatch && zhMatch.index > 0) {
      definitionEn = defLine.slice(0, zhMatch.index).trim();
      translationZh = defLine.slice(zhMatch.index).trim();
    } else {
      definitionEn = defLine.replace(/\s*:\s*$/, '');
      // Look for Chinese translation in subsequent lines
      const translationIndex = lines.findIndex((line, index) => 
        index > definitionIndex && /[\u3400-\u9fff]/.test(line)
      );
      if (translationIndex >= 0) {
        translationZh = lines[translationIndex];
      }
    }
  }

  // Extract examples after both the English definition and its Chinese gloss
  let exampleStart = definitionIndex >= 0 ? definitionIndex + 1 : 0;
  if (translationZh) {
    const zhIndex = lines.findIndex((line, index) => index >= exampleStart && line === translationZh);
    if (zhIndex >= 0) exampleStart = zhIndex + 1;
  }
  const definitionKey = normalizeComparable(definitionEn);
  const isNonExampleLine = (line) => {
    // Stop at Idioms section or next major section
    if (/^###\s*\*?\s*idioms\s*\*?$/i.test(line)) return true;
    if (/^##\s+Examples/i.test(line)) return true;
    if (/^##/.test(line)) return true;
    if (/^###/.test(line)) return true;
    // Skip metadata lines
    if (/^(uk|us)$/i.test(line)) return true;
    if (/^your browser doesn't support html5 audio$/i.test(line)) return true;
    if (isPhoneticLine(line)) return true;
    if (isMetadataResidueLine(line)) return true;
    if (/^(verb|noun|adjective|adverb|preposition|conjunction|interjection)$/i.test(line)) return true; // POS
    if (/^(Add to word list|To top)$/i.test(line)) return true;
    // Skip lines that are just links or navigation
    if (/^\[Share on|^exit$|^Browse|^New Words|^Word of the Day/i.test(line)) return true;
    // Skip section headers like "Synonym", "Opposites", "Compare"
    if (/^(Synonym|Opposites|Compare|Idioms?|Related word|Phrasal verb|See more)$/i.test(line)) return true;
    // Skip single words (likely synonyms/antonyms in lists) — EN-ZH path only
    if (!isEnglishEdition && /^[a-z]+$/i.test(line) && line.length < 15) return true;
    // Skip "- " on EN-ZH; English edition handles bullets in the collector loop
    if (!isEnglishEdition && /^- /.test(line)) return true;
    return false;
  };

  // Extract examples - include both inline examples and ## Examples section
  const examples = [];
  let stopCollecting = false;
  let inExamplesSection = false;
  for (const line of lines.slice(exampleStart)) {
    // Stop at Idioms. After cleanMarkdown, "### **Idioms**" becomes "Idioms".
    if (/^###\s*\*?\s*idioms\s*\*?$/i.test(line) || /^idioms?$/i.test(line)) { stopCollecting = true; break; }
    // Handle ## sections
    if (/^##/.test(line)) {
      if (/^##\s+Examples/i.test(line)) { inExamplesSection = true; continue; }
      stopCollecting = true;
      continue;
    }
    // Stop at ### sections (except inside ## Examples where we already handled)
    if (/^###/.test(line)) { stopCollecting = true; continue; }
    if (stopCollecting) continue;
    // Stop at Synonym/Opposites/Compare headers (inline section markers)
    if (/^(Synonym|Opposites|Compare|Idioms?)$/i.test(line)) { stopCollecting = true; break; }
    // Skip metadata lines
    if (/^(uk|us)$/i.test(line)) continue;
    if (/^your browser doesn't support html5 audio$/i.test(line)) continue;
    if (isPhoneticLine(line)) continue;
    if (definitionKey && normalizeComparable(line) === definitionKey) continue;
    if (translationZh && line === translationZh) continue;
    if (isMetadataResidueLine(line)) continue;
    if (/^(verb|noun|adjective|adverb|preposition|conjunction|interjection)$/i.test(line)) continue; // POS
    if (/^(Add to word list|To top)$/i.test(line)) continue;
    // Skip lines that are just links or navigation
    if (/^\[Share on|^exit$|^Browse|^New Words|^Word of the Day/i.test(line)) continue;
    // Skip section headers like "Synonym", "Opposites", "Compare"
    if (/^(Synonym|Opposites|Compare|Idioms?|Related word|Phrasal verb|See more)$/i.test(line)) continue;
    // Skip single words (likely synonyms/antonyms in lists) — EN-ZH only;
    // English edition examples often start with "- " bullets instead.
    if (!isEnglishEdition && /^[a-z]+$/i.test(line) && line.length < 15) continue;
    // EN-ZH: skip "- " related lists. English edition: treat "- " as example bullets.
    if (/^- /.test(line)) {
      if (!isEnglishEdition) continue;
      const bullet = line.replace(/^-+\s*/, '').trim();
      if (!bullet || isJunkEnglishExampleLine(bullet)) continue;
      const item = splitEnglishChinese(bullet);
      if (item.en && isAdmissibleExampleEnglish(item.en)) examples.push({ en: item.en, zh: '' });
      continue;
    }
    // Skip corpus attribution lines
    if (/^From the Cambridge English Corpus$/i.test(line)) continue;
    // Skip copyright/translation notices
    if (/^\((?:Definition|Translation) of\b/i.test(line)) continue;
    if (!/[A-Za-z]/.test(line)) continue;
    if (isEnglishEdition && isJunkEnglishExampleLine(line)) continue;
    const item = splitEnglishChinese(line);
    if (item.en && isAdmissibleExampleEnglish(item.en)) {
      examples.push(isEnglishEdition ? { en: item.en, zh: '' } : item);
    }
  }

  // Extract inflected headwords
  const inflectedHeadword = lines.find((line) => new RegExp(`\\[\\s*${inflectionLabel}\\s*\\]`, 'i').test(line))
    ?.replace(/\[.*$/, '').trim()
    || lines.find((line) => new RegExp(`\\b${inflectionLabel}\\b`, 'i').test(line))
    ?.replace(new RegExp(`\\s*${inflectionLabel}\\s*$`, 'i'), '').trim();

  return {
    headword: inflectedHeadword || explicitHeadword || fallbackWord,
    part_of_speech: partOfSpeech,
    label,
    level,
    grammar,
    register,
    definition_en: definitionEn,
    translation_zh: translationZh,
    examples,
  };
}

/**
 * Parse Cambridge markdown into structured data
 * Handles both structured (### headings) and flat structures
 */
function parseCambridgeMarkdown(markdown, { word, sourceUrl, edition } = {}) {
  const resolvedEdition = resolveCambridgeEdition(edition);
  const isEnglishEdition = resolvedEdition === 'english';
  // Remove everything after Examples section
  const sourceText = String(markdown || '').split(/^## Examples of\b/im)[0];
  
  // Find all ### headings
  const headingPattern = /^###\s+(.+)$/gm;
  const allMatches = Array.from(sourceText.matchAll(headingPattern));

  // Filter to only POS-type headings - exclude "Idioms", "See more results", etc.
  const posHeadingPattern = /(?:noun|verb|adjective|adverb|pronoun|preposition|conjunction|exclamation|determiner|modal verb|phrasal verb)/i;
  const matches = allMatches.filter(m => posHeadingPattern.test(m[1]));

  let senses = [];

  if (matches.length > 0) {
    // Format 1: structured with ### POS headings (e.g., vibe)
    senses = matches.map((match, index) => {
      const end = matches[index + 1]?.index ?? sourceText.length;
      return parseSense(`${match[1]}\n${sourceText.slice(match.index + match[0].length, end)}`, word, resolvedEdition);
    }).filter((sense) => sense.definition_en || (!isEnglishEdition && sense.translation_zh));
  } else {
    // Format 2: flat structure without ### headings (e.g., mud)
    // Look for POS line pattern like "noun[[ U ]](url)"
    // Match a part-of-speech only when it begins its own Markdown line.
    // Without the anchor, words such as "pronoun" in unrelated page content
    // can be mistaken for the entry's part of speech.
    const posLinePattern = /^\s*(noun|verb|adjective|adverb|pronoun|preposition|conjunction|exclamation|determiner|modal verb|phrasal verb)\b/im;
    const posLineMatch = sourceText.match(posLinePattern);
    
    if (posLineMatch) {
      const posStart = posLineMatch.index;
      const beforePos = sourceText.slice(0, posStart).trim();
      
      // Extract headword from before POS line
      const headwordMatch = beforePos.match(/([A-Za-z]+(?:['''][A-Za-z]+)*)\s*$/i);
      const extractedHeadword = headwordMatch?.[1] || word;

      const senseBlock = sourceText.slice(posStart);
      senses = [parseSense(`${extractedHeadword}\n${senseBlock}`, word, resolvedEdition)]
        .filter((sense) => sense.definition_en || (!isEnglishEdition && sense.translation_zh));
    }
  }

  if (!senses.length) throw new Error('Cambridge page contained no parseable senses');

  // The corpus examples live after the main dictionary entry. Attach them to
  // the primary sense while excluding the source-attribution/disclaimer lines.
  const corpusExamples = extractCambridgeExamplesSection(markdown, word);
  if (corpusExamples.length) {
    senses[0].examples = unique(
      [...(senses[0].examples || []), ...corpusExamples],
      ({ en }) => normalizeComparable(en)
    );
  }

  // AOW's fit Markdown can place CEFR after the corpus examples section.
  if (!senses.some((sense) => sense.level)) {
    const globalLevel = String(markdown || '').split(/^##\s+Translations\b/im)[0]
      .split(/\r?\n/).map(cleanMarkdown)
      .find((line) => /^(A1|A2|B1|B2|C1|C2)$/i.test(line));
    if (globalLevel) senses[0].level = globalLevel;
  }

  // Extract phonetics
  const phonetics = {};
  const pronunciationBlock = sourceText.match(/\buk\b([\s\S]*?)(?=^###\s+)/im)?.[1]
    || sourceText.match(/\buk\b([\s\S]*?)(?=^Add to word list|^[A-Z][A-Za-z -]+$)/im)?.[1]
    || '';
  const pronunciationMatches = Array.from(pronunciationBlock.matchAll(/(\/[^/\n]+\/)(?:\s*(?:us|uk)\b)?/gi), (match) => match[1]);
  if (pronunciationMatches[0]) phonetics.uk = pronunciationMatches[0];
  if (pronunciationMatches[1]) phonetics.us = pronunciationMatches[1];
  
  // Extract audio URLs
  const audio = unique(Array.from(sourceText.matchAll(/\((https?:\/\/[^)]+\.mp3(?:\?[^)]*)?)\)/gi), (match) => match[1]));
  
  // Extract copyright
  const copyrightMatch = isEnglishEdition
    ? (sourceText.match(/from the Cambridge ([^©\n]+?)\s*(©\s*Cambridge University Press)/i)
      || sourceText.match(/\(Definition of[\s\S]*?from the Cambridge ([^)]+?)\s+(©\s*Cambridge University Press)\)/i))
    : sourceText.match(/\(Translation of[\s\S]*?from the ([^)]+?)\s+(©\s*Cambridge University Press)\)/i);
  
  // Extract idioms from the ### **Idioms** section
  const idioms = [];
  const idiomsSection = sourceText.match(/###\s+\*\*?Idioms\*\*?([\s\S]*)/im);
  if (idiomsSection && idiomsSection[1]) {
    const idiomMatches = Array.from(idiomsSection[1].matchAll(/\[(.+?)\]\(https:\/\/[^)]+\)/g), (m) => cleanMarkdown(m[1]));
    idioms.push(...idiomMatches.filter(i =>
      i &&
      !i.toLowerCase().includes('meaning') &&
      !i.toLowerCase().includes('dictionary') &&
      !i.toLowerCase().includes('cambridge')
    ));
  }

  const idiomKeys = new Set(idioms.map((item) => normalizeComparable(item)));
  for (const sense of senses) {
    let examples = sense.examples || [];
    if (idiomKeys.size) {
      examples = examples.filter((item) => !idiomKeys.has(normalizeComparable(item.en)));
    }
    sense.examples = sanitizeExampleSentences(examples);
  }

  // Extract collocations from ## Collocations section (kept on cambridge object;
  // en_en merge policy still prefers Dify for collocations display enrichment)
  const collocationsSection = sourceText.match(/##\s+Collocations([\s\S]*?)(?=^##|\Z)/im);
  const collocations = collocationsSection ? unique(
    Array.from(collocationsSection[1].matchAll(/^- (.+)$/gm), (m) => cleanMarkdown(m[1].trim()))
    .filter(Boolean)
  ) : [];

  // Extract inflections
  const inflections = unique(
    senses.map((sense) => sense.headword)
      .filter((headword) => headword && headword.toLowerCase() !== String(word || '').toLowerCase())
  );

  const baseUrl = cambridgeBaseUrl(resolvedEdition);
  const primaryDef = senses[0].definition_en || '';
  const primaryZh = isEnglishEdition ? '' : (senses[0].translation_zh || '');

  return {
    edition: resolvedEdition,
    headword: String(word || senses[0].headword || '').trim(),
    raw_markdown: String(markdown || ''),
    phonetic: phonetics.uk || phonetics.us || '',
    phonetics,
    pos: unique(senses.map((sense) => sense.part_of_speech).filter(Boolean)).join(' / '),
    level: unique(senses.map((sense) => sense.level).filter(Boolean)).join(' / '),
    senses,
    definitions_en: senses.map((sense) => sense.definition_en).filter(Boolean),
    translation_main: isEnglishEdition ? primaryDef : primaryZh,
    meaning_zh: primaryZh,
    other_meanings: unique(
      senses.slice(1).map((sense) => ({
        meaning: isEnglishEdition ? sense.definition_en : sense.translation_zh,
        context: isEnglishEdition
          ? [sense.label, sense.part_of_speech].filter(Boolean).join(' · ')
          : [sense.label, sense.definition_en].filter(Boolean).join(' · '),
      })),
      (item) => normalizeComparable(`${item.meaning}\0${item.context}`)
    ),
    example_sentences: sanitizeExampleSentences(unique(
      senses.flatMap((sense) => sense.examples),
      (item) => normalizeComparable(`${item.en}\0${item.zh}`)
    )),
    idioms,
    collocations,
    inflections,
    audio,
    source: isEnglishEdition
      ? (copyrightMatch?.[1]?.trim() || 'Cambridge Dictionary')
      : (copyrightMatch?.[1]?.trim() || 'Cambridge English-Chinese (Simplified) Dictionary'),
    source_url: sourceUrl || `${baseUrl}/${encodeURIComponent(String(word || '').toLowerCase())}`,
    copyright: copyrightMatch?.[2] || '© Cambridge University Press',
  };
}

function dictionaryPayloadMatchesWord(payload, word) {
  const normalize = (value) => String(value || '').trim().toLowerCase().replace(/isation\b/g, 'ization');
  const headword = normalize(payload?.headword || payload?.word);
  return !headword || headword === normalize(word);
}

function stripRecursiveDictFields(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const copy = { ...obj };
  delete copy.cambridge_raw;
  delete copy.dify_raw;
  delete copy.raw_markdown;
  return copy;
}

function compactCambridgeForMerge(cambridge) {
  return stripRecursiveDictFields(cambridge);
}

function mergeCambridgeWithDify(cambridge, dify = {}, options = {}) {
  const cleanCambridge = compactCambridgeForMerge(cambridge);
  const cleanDify = stripRecursiveDictFields(dify);
  const mode = options.mode
    || (cleanCambridge?.edition === 'english' ? 'en_en' : 'en_zh');
  const cambridgeValues = Object.fromEntries(
    Object.entries(cleanCambridge || {}).filter(([, value]) => (
      value !== '' && value != null && (!Array.isArray(value) || value.length > 0)
    ))
  );
  const cambridgeMeanings = new Set([
    normalizeComparable(cleanCambridge.translation_main),
    normalizeComparable(cleanCambridge.meaning_zh),
    ...(cleanCambridge.senses || []).map((s) => normalizeComparable(s.translation_zh)),
    ...(cleanCambridge.other_meanings || []).map((m) => normalizeComparable(m.meaning)),
  ].filter(Boolean));

  const filteredDifyOtherMeanings = (Array.isArray(cleanDify.other_meanings) ? cleanDify.other_meanings : []).filter((item) => {
    const norm = normalizeComparable(item.meaning || item.meaning_zh || item.meaning_en);
    return norm && !cambridgeMeanings.has(norm);
  });

  const enrichment = {
    collocations: unique(
      (Array.isArray(cleanDify.collocations) ? cleanDify.collocations : [])
        .filter((item) => item && !isInstantTemplateCollocation(item, cleanCambridge.headword || cleanDify.headword)),
      (item) => normalizeComparable(item)
    ),
    synonyms: unique(
      (Array.isArray(cleanDify.synonyms) ? cleanDify.synonyms : []).filter(Boolean),
      (item) => normalizeComparable(item)
    ),
    antonyms: unique(
      (Array.isArray(cleanDify.antonyms) ? cleanDify.antonyms : []).filter(Boolean),
      (item) => normalizeComparable(item)
    ),
  };

  if (mode === 'en_en') {
    const definitionsEn = (Array.isArray(cleanCambridge.definitions_en) && cleanCambridge.definitions_en.length)
      ? cleanCambridge.definitions_en
      : (Array.isArray(cleanDify.definitions_en) ? cleanDify.definitions_en : []);
    const mergedEn = {
      ...cleanDify,
      ...cambridgeValues,
      edition: 'english',
      meaning_zh: '',
      translation_main: definitionsEn[0] || cleanCambridge.translation_main || '',
      definitions_en: definitionsEn,
      business_notes: '',
      scenarios: [],
      example_sentences: sanitizeExampleSentences(cleanCambridge.example_sentences || []),
      other_meanings: cleanCambridge.other_meanings || [],
      ...enrichment,
      idioms: cleanCambridge.idioms || [],
      cambridge_raw: cleanCambridge,
      dify_raw: cleanDify,
      field_sources: {},
    };
    for (const key of Object.keys(mergedEn)) {
      if (['cambridge_raw', 'dify_raw', 'field_sources'].includes(key)) continue;
      if (['collocations', 'synonyms', 'antonyms'].includes(key)) {
        mergedEn.field_sources[key] = 'dify';
        continue;
      }
      if (key === 'example_sentences' || key === 'definitions_en' || key === 'senses') {
        mergedEn.field_sources[key] = 'cambridge';
        continue;
      }
      mergedEn.field_sources[key] = Object.prototype.hasOwnProperty.call(cambridgeValues, key) ? 'cambridge' : 'dify';
    }
    return mergedEn;
  }

  const merged = {
    ...cleanDify,
    ...cambridgeValues,
    direction_resolved: cleanDify.direction_resolved || 'en_to_zh',
    // 仅展示 Cambridge 例句，不使用 Dify 补充例句；并消毒元数据残片
    example_sentences: sanitizeExampleSentences(cleanCambridge.example_sentences || []),
    other_meanings: unique(
      [...(cleanCambridge.other_meanings || []), ...filteredDifyOtherMeanings],
      (item) => normalizeComparable(item.meaning || item.meaning_zh || item.meaning_en)
    ),
    // 搭配 / 同义 / 反义：仅 Dify 工作流（剔除 instant 模板假数据）
    ...enrichment,
    idioms: cleanCambridge.idioms || [],
    cambridge_raw: cleanCambridge,
    dify_raw: cleanDify,
    field_sources: {},
  };
  for (const key of Object.keys(merged)) {
    if (['cambridge_raw', 'dify_raw', 'field_sources'].includes(key)) continue;
    if (['collocations', 'synonyms', 'antonyms'].includes(key)) {
      merged.field_sources[key] = 'dify';
      continue;
    }
    if (key === 'example_sentences') {
      merged.field_sources[key] = 'cambridge';
      continue;
    }
    merged.field_sources[key] = Object.prototype.hasOwnProperty.call(cambridgeValues, key) ? 'cambridge' : 'dify';
  }
  return merged;
}

const CAMBRIDGE_BREAKER_THRESHOLD = 3;
const cambridgeCircuit = {
  consecutiveFailures: 0,
  openUntil: 0,
  lastError: '',
};

function getCambridgeBreakerCooldownMs() {
  const raw = process.env.CAMBRIDGE_BREAKER_COOLDOWN_MS;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return 60 * 1000;
}

function isRetryableInfraError(error) {
  const msg = String(error?.message || error || '');
  return /\b5\d\d\b|Target crashed|timeout|timed out|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed/i.test(msg);
}

function getCambridgeCircuitState() {
  return {
    ...cambridgeCircuit,
    isOpen: Date.now() < cambridgeCircuit.openUntil,
  };
}

function resetCambridgeCircuit() {
  cambridgeCircuit.consecutiveFailures = 0;
  cambridgeCircuit.openUntil = 0;
  cambridgeCircuit.lastError = '';
}

async function fetchCambridgeEntry(word, options = {}) {
  if (!isSingleEnglishWord(word)) throw new Error('Cambridge lookup requires one English word');
  const now = Date.now();
  if (now < cambridgeCircuit.openUntil) {
    const err = new Error('Cambridge circuit open (cooldown)');
    err.code = 'CAMBRIDGE_CIRCUIT_OPEN';
    throw err;
  }

  const edition = resolveCambridgeEdition(options.edition);
  const base = cambridgeBaseUrl(edition);
  const sourceUrl = `${base}/${encodeURIComponent(String(word).toLowerCase())}`;
  const fetcher = typeof options.fetcher === 'function' ? options.fetcher : fetchUrlContent;
  try {
    const result = await fetcher(sourceUrl);
    resetCambridgeCircuit();
    return parseCambridgeMarkdown(result.markdown, { word, sourceUrl, edition });
  } catch (error) {
    if (isRetryableInfraError(error)) {
      cambridgeCircuit.consecutiveFailures += 1;
      cambridgeCircuit.lastError = String(error?.message || error || '');
      const cooldownMs = getCambridgeBreakerCooldownMs();
      if (cooldownMs > 0 && cambridgeCircuit.consecutiveFailures >= CAMBRIDGE_BREAKER_THRESHOLD) {
        cambridgeCircuit.openUntil = Date.now() + cooldownMs;
        console.warn(
          `[Cambridge Breaker] opened for ${cooldownMs}ms after ${cambridgeCircuit.consecutiveFailures} failures: ${cambridgeCircuit.lastError.slice(0, 160)}`,
        );
      }
    }
    throw error;
  }
}

module.exports = {
  isSingleEnglishWord,
  isMetadataResidueLine,
  isAdmissibleExampleEnglish,
  sanitizeExampleSentences,
  isInstantTemplateCollocation,
  dictionaryPayloadMatchesWord,
  parseCambridgeMarkdown,
  stripRecursiveDictFields,
  compactCambridgeForMerge,
  mergeCambridgeWithDify,
  fetchCambridgeEntry,
  getCambridgeCircuitState,
  resetCambridgeCircuit,
  resolveCambridgeEdition,
  cambridgeBaseUrl,
  CAMBRIDGE_BASE,
  CAMBRIDGE_BASES,
};
