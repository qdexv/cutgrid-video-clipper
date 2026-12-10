function quantile(sortedArr, q) {
  if (!sortedArr.length) return 0;
  const pos = (sortedArr.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sortedArr[base + 1] !== undefined) {
    return sortedArr[base] + rest * (sortedArr[base + 1] - sortedArr[base]);
  }
  return sortedArr[base];
}

function normalizeChannel(values, minScaleSpan = 0.14, floorGate = 0.08) {
  if (!values.length) return [];
  const sorted = [...values].sort((a, b) => a - b);
  const p5 = quantile(sorted, 0.05);
  const p95 = quantile(sorted, 0.95);
  const maxVal = sorted[sorted.length - 1];

  // If signal has virtually zero energy across the entire video, return zeros instead of amplifying noise
  if (maxVal < 1e-4 || p95 < 0.015) {
    return values.map(() => 0);
  }

  const span = Math.max(minScaleSpan, p95 - p5);
  const energyGate = Math.min(1, p95 / floorGate);

  return values.map((v) => {
    const scaled = Math.max(0, Math.min(1, (v - p5) / span));
    return Number((scaled * energyGate).toFixed(4));
  });
}

function normalizeWeights(rawWeights, hasAudio) {
  const base = {
    audioIntensity: hasAudio ? Math.max(0, Number(rawWeights?.audioIntensity ?? 0.35)) : 0,
    motionIntensity: Math.max(0, Number(rawWeights?.motionIntensity ?? 0.25)),
    sceneChanges: Math.max(0, Number(rawWeights?.sceneChanges ?? 0.20)),
    speechActivity: hasAudio ? Math.max(0, Number(rawWeights?.speechActivity ?? 0.10)) : 0,
    audioVariation: hasAudio ? Math.max(0, Number(rawWeights?.audioVariation ?? 0.10)) : 0
  };

  let sum = Object.values(base).reduce((acc, v) => acc + v, 0);
  if (sum <= 1e-6) {
    // Fallback weights if user zeroed everything or no audio exists
    if (hasAudio) {
      return { audioIntensity: 0.35, motionIntensity: 0.25, sceneChanges: 0.20, speechActivity: 0.10, audioVariation: 0.10 };
    }
    return { audioIntensity: 0, motionIntensity: 0.58, sceneChanges: 0.42, speechActivity: 0, audioVariation: 0 };
  }

  return {
    audioIntensity: base.audioIntensity / sum,
    motionIntensity: base.motionIntensity / sum,
    sceneChanges: base.sceneChanges / sum,
    speechActivity: base.speechActivity / sum,
    audioVariation: base.audioVariation / sum
  };
}

export function scoreHighlights({
  duration,
  hasAudio = true,
  audioBins = [],
  motionBins = [],
  sceneBins = [],
  speechBins = [],
  silenceIntervals = [],
  sceneCuts = [],
  settings = {},
  skipNormalization = false
}) {
  const binSeconds = 0.5;
  const totalBins = Math.max(
    1,
    Math.ceil((duration || 1) / binSeconds),
    audioBins.length,
    motionBins.length,
    sceneBins.length
  );

  const rawAudioIntensity = [];
  const rawAudioVariation = [];
  const rawMotion = [];
  const rawScene = [];
  const rawSpeech = [];

  for (let i = 0; i < totalBins; i++) {
    rawAudioIntensity.push(audioBins[i]?.audioIntensity ?? 0);
    rawAudioVariation.push(audioBins[i]?.audioVariation ?? 0);
    rawMotion.push(motionBins[i]?.motionIntensity ?? 0);
    rawScene.push(sceneBins[i]?.sceneChange ?? 0);
    rawSpeech.push(speechBins[i]?.speechActivity ?? audioBins[i]?.speechActivity ?? 0);
  }

  const clamp01 = (arr) => arr.map((v) => Number(Math.max(0, Math.min(1, Number(v) || 0)).toFixed(4)));
  const normAudioIntensity = skipNormalization ? clamp01(rawAudioIntensity) : normalizeChannel(rawAudioIntensity);
  const normAudioVariation = skipNormalization ? clamp01(rawAudioVariation) : normalizeChannel(rawAudioVariation, 0.12, 0.06);
  const normMotion = skipNormalization ? clamp01(rawMotion) : normalizeChannel(rawMotion, 0.14, 0.06);
  const normScene = skipNormalization ? clamp01(rawScene) : normalizeChannel(rawScene, 0.16, 0.08);
  const normSpeech = skipNormalization ? clamp01(rawSpeech) : normalizeChannel(rawSpeech, 0.14, 0.06);

  // Adaptively focus weights toward channels that actually carry dynamic variance
  const baseWeights = normalizeWeights(settings.weights, hasAudio);
  const channelActivity = (arr) => {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    const p10Val = quantile(s, 0.10);
    const p95Val = quantile(s, 0.95);
    if (p95Val < 0.05) return 0.1;
    const spread = p95Val - p10Val;
    return Math.max(0.25, Math.min(1.0, p95Val * 0.65 + spread * 0.85));
  };

  const activeRawWeights = {
    audioIntensity: baseWeights.audioIntensity * channelActivity(normAudioIntensity),
    motionIntensity: baseWeights.motionIntensity * channelActivity(normMotion),
    sceneChanges: baseWeights.sceneChanges * channelActivity(normScene),
    speechActivity: baseWeights.speechActivity * channelActivity(normSpeech),
    audioVariation: baseWeights.audioVariation * channelActivity(normAudioVariation)
  };
  const activeWeightSum = Object.values(activeRawWeights).reduce((s, v) => s + v, 0) || 1;
  const weights = {
    audioIntensity: activeRawWeights.audioIntensity / activeWeightSum,
    motionIntensity: activeRawWeights.motionIntensity / activeWeightSum,
    sceneChanges: activeRawWeights.sceneChanges / activeWeightSum,
    speechActivity: activeRawWeights.speechActivity / activeWeightSum,
    audioVariation: activeRawWeights.audioVariation / activeWeightSum
  };

  // Build quick lookup for bins inside long silence dead zones
  const inSilence = new Uint8Array(totalBins);
  for (const iv of silenceIntervals) {
    if (iv.duration < 1.5) continue;
    const sIdx = Math.max(0, Math.floor(iv.start / binSeconds));
    const eIdx = Math.min(totalBins - 1, Math.floor(iv.end / binSeconds));
    for (let i = sIdx; i <= eIdx; i++) inSilence[i] = 1;
  }

  const rawComposite = [];
  for (let i = 0; i < totalBins; i++) {
    let score =
      normAudioIntensity[i] * weights.audioIntensity +
      normMotion[i] * weights.motionIntensity +
      normScene[i] * weights.sceneChanges +
      normSpeech[i] * weights.speechActivity +
      normAudioVariation[i] * weights.audioVariation;

    // Penalize dead silence sections gently when audio track exists
    if (hasAudio && inSilence[i] === 1) {
      score *= 0.4;
    }
    rawComposite.push(Number(Math.max(0, Math.min(1, score)).toFixed(4)));
  }

  // Smooth over a 2.5s window (5 bins) to detect sustained moments rather than 1-frame spikes
  const kernel = [0.1, 0.2, 0.4, 0.2, 0.1];
  const rawSmoothed = rawComposite.map((_, i) => {
    let acc = 0;
    let wSum = 0;
    for (let k = -2; k <= 2; k++) {
      const idx = i + k;
      if (idx >= 0 && idx < rawComposite.length) {
        const w = kernel[k + 2];
        acc += rawComposite[idx] * w;
        wSum += w;
      }
    }
    return acc / (wSum || 1);
  });

  // Stretch contrast relative to active dynamic range so strong peaks score confidently (80-96)
  const sortedSmooth = [...rawSmoothed].sort((a, b) => a - b);
  const p10 = quantile(sortedSmooth, 0.10);
  const p98 = quantile(sortedSmooth, 0.98);
  const activeSpan = p98 - p10;
  const smoothed = rawSmoothed.map((val) => {
    if (activeSpan < 0.04 || p98 < 0.08) {
      return Number(val.toFixed(4));
    }
    const stretched = Math.max(0, Math.min(1, (val - p10) / Math.max(0.14, activeSpan)));
    const calibrated = Math.pow(stretched, 0.85) * 0.72 + val * 0.28;
    return Number(Math.max(0, Math.min(1, calibrated)).toFixed(4));
  });

  const timeline = [];
  for (let i = 0; i < totalBins; i++) {
    timeline.push({
      t: Number((i * binSeconds).toFixed(2)),
      audioIntensity: normAudioIntensity[i],
      audioVariation: normAudioVariation[i],
      motionIntensity: normMotion[i],
      sceneChange: normScene[i],
      speechActivity: normSpeech[i],
      dbfs: audioBins[i]?.dbfs ?? -96,
      rawScore: rawComposite[i],
      highlightScore: smoothed[i],
      isSilence: inSilence[i] === 1
    });
  }

  // Peak detection
  const sensitivity = Math.max(0.1, Math.min(1.0, Number(settings.highlightSensitivity ?? 0.52)));
  const sortedScores = [...smoothed].sort((a, b) => a - b);
  const p60 = quantile(sortedScores, 0.60);
  const p85 = quantile(sortedScores, 0.85);
  const dynamicFloor = p60 + (1 - sensitivity) * (p85 - p60);
  const minThreshold = Math.max(0.06, Math.min(dynamicFloor, 0.60 - sensitivity * 0.42));

  const localPeaks = [];
  for (let i = 0; i < timeline.length; i++) {
    const val = timeline[i].highlightScore;
    const prev = i > 0 ? timeline[i - 1].highlightScore : -1;
    const next = i < timeline.length - 1 ? timeline[i + 1].highlightScore : -1;

    if (val >= prev && val >= next && val >= minThreshold) {
      localPeaks.push(i);
    }
  }

  // Fallback for flat low-energy videos: pick top distributed windows if no local peak cleared threshold
  if (localPeaks.length === 0 && timeline.length > 0) {
    const rankedIndices = timeline
      .map((item, idx) => ({ idx, score: item.highlightScore }))
      .sort((a, b) => b.score - a.score);
    for (const cand of rankedIndices) {
      if (cand.score > 0 || localPeaks.length === 0) {
        localPeaks.push(cand.idx);
        if (localPeaks.length >= 3) break;
      }
    }
  }

  // Sort candidates descending by highlight score
  localPeaks.sort((a, b) => timeline[b].highlightScore - timeline[a].highlightScore);

  const targetDuration = Math.max(4, Number(settings.defaultClipDuration ?? 30));
  const minSpacing = Math.max(3, Number(settings.minClipSpacingSeconds ?? 15));
  const effectivePeakSpacing = duration > targetDuration * 1.6
    ? Math.max(minSpacing, Math.min(targetDuration * 0.85, duration * 0.35))
    : minSpacing;
  const maxClips = Math.max(1, Math.min(30, Number(settings.maxClipsPerVideo ?? 12)));
  const selectedCandidates = [];

  for (const peakIdx of localPeaks) {
    const peakTime = timeline[peakIdx].t;
    const tooClose = selectedCandidates.some((c) => Math.abs(c.peakTime - peakTime) < effectivePeakSpacing);
    if (tooClose) continue;

    // Expand cluster around peak while score stays above 55% of peak score
    const peakScore = timeline[peakIdx].highlightScore;
    const clusterCutoff = peakScore * 0.55;
    let leftIdx = peakIdx;
    let rightIdx = peakIdx;
    while (leftIdx > 0 && timeline[leftIdx - 1].highlightScore >= clusterCutoff && (peakIdx - leftIdx) < 20) {
      leftIdx--;
    }
    while (rightIdx < timeline.length - 1 && timeline[rightIdx + 1].highlightScore >= clusterCutoff && (rightIdx - peakIdx) < 20) {
      rightIdx++;
    }

    const windowBins = timeline.slice(leftIdx, rightIdx + 1);
    const avgOf = (key) => Number((windowBins.reduce((s, b) => s + b[key], 0) / Math.max(1, windowBins.length)).toFixed(3));
    const maxOf = (key) => Math.max(...windowBins.map((b) => b[key]));

    const breakdown = {
      audioIntensity: avgOf('audioIntensity'),
      motionIntensity: avgOf('motionIntensity'),
      sceneChanges: Number(maxOf('sceneChange').toFixed(3)),
      speechActivity: avgOf('speechActivity'),
      audioVariation: avgOf('audioVariation')
    };

    const cutsInWindow = sceneCuts.filter((c) => c.timestamp >= leftIdx * binSeconds - 1 && c.timestamp <= (rightIdx + 1) * binSeconds + 1).length;
    const peakDb = Math.max(...windowBins.map((b) => b.dbfs));

    // Transparent, strictly algorithmic (non-AI) signal reasoning
    const reasons = [];
    if (hasAudio && breakdown.audioIntensity >= 0.45) {
      reasons.push(`High audio energy (${peakDb > -90 ? `${peakDb.toFixed(1)} dBFS` : 'peak'})`);
    }
    if (hasAudio && breakdown.audioVariation >= 0.4) {
      reasons.push('Sudden audio intensity spike');
    }
    if (breakdown.motionIntensity >= 0.4) {
      reasons.push(`Elevated visual motion (${Math.round(breakdown.motionIntensity * 100)}%)`);
    }
    if (cutsInWindow > 0 || breakdown.sceneChanges >= 0.45) {
      reasons.push(cutsInWindow > 0 ? `${cutsInWindow} scene cut${cutsInWindow > 1 ? 's' : ''} detected` : 'Strong frame composition shift');
    }
    if (hasAudio && breakdown.speechActivity >= 0.45) {
      reasons.push('Dense speech-band cadence');
    }
    if (reasons.length === 0) {
      reasons.push(hasAudio ? 'Top composite DSP + OpenCV signal window' : 'Top visual motion + scene signal window');
    }

    selectedCandidates.push({
      peakTime,
      clusterStart: Number((leftIdx * binSeconds).toFixed(2)),
      clusterEnd: Number(((rightIdx + 1) * binSeconds).toFixed(2)),
      score: Number((peakScore * 100).toFixed(1)),
      normalizedScore: peakScore,
      breakdown,
      reasons
    });

    if (selectedCandidates.length >= maxClips) break;
  }

  return {
    methodology: 'Traditional DSP + OpenCV signal scoring (non-AI: measures loudness, frequency-band speech energy, optical flow motion, and histogram scene cuts — does not evaluate semantic meaning).',
    weightsUsed: weights,
    binSeconds,
    timeline,
    candidates: selectedCandidates
  };
}
