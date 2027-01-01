const mongoose = require('mongoose');
const { persistDetectionImages } = require('../utils/detectionImageStore');

const detectionSchema = new mongoose.Schema({
  device: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Device',
    required: true
  },
  image: {
    url: String,
    filename: String,
    size: Number
  },
  zoomed_image: {
    url: String,
    filename: String,
    size: Number
  },
  // Dual camera support - images from both cameras
  tapo_image: {
    url: String,
    filename: String,
    size: Number
  },
  tapo_zoomed_image: {
    url: String,
    filename: String,
    size: Number
  },
  raspberry_pi_image: {
    url: String,
    filename: String,
    size: Number
  },
  raspberry_pi_zoomed_image: {
    url: String,
    filename: String,
    size: Number
  },
  detections: [{
    class: String,
    confidence: Number,
    bbox: {
      x: Number,
      y: Number,
      width: Number,
      height: Number
    },
    position: {
      center_x: Number,
      center_y: Number,
      width: Number,
      height: Number
    },
    size_category: String,
    detection_quality: String,
    camera_source: {
      type: String,
      enum: ['tapo', 'raspberry-pi','local', 'both', 'unknown'],
      default: 'unknown'
    },
    esp_rot: Number,
    esp_tilt: Number,
    is_target_bird: Boolean,
    bird_id: String,
    source_model: String,
    camera_id: String,
    reaction: {
      type: String,
      enum: ['save', 'save_and_shoot', null]
    },
    shoot: {
      water: Boolean,
      laser: Boolean,
      audio: Boolean,
      flash: Boolean
    }
  }],
  target_bird: {
    bird_id: String,
    class: String,
    confidence: Number,
    bbox: {
      x: Number,
      y: Number,
      width: Number,
      height: Number
    },
    position: {
      center_x: Number,
      center_y: Number,
      width: Number,
      height: Number
    },
    camera_source: {
      type: String,
      enum: ['tapo', 'raspberry-pi', 'local', 'both', 'unknown', 'direct', null],
      default: undefined
    },
    esp_rot: Number,
    esp_tilt: Number,
    is_target_bird: Boolean,
    tooFar: { type: Boolean, default: false }
  },
  // One entry per bird in the image. Tinder reviews only role "main".
  birds: [{
    bird_id: { type: String, required: true },
    role: { type: String, enum: ['main', 'side'], required: true },
    camera_source: {
      type: String,
      enum: ['tapo', 'raspberry-pi', 'local', 'both', 'unknown', 'direct'],
      default: 'unknown'
    },
    bbox: {
      x: Number,
      y: Number,
      width: Number,
      height: Number
    },
    position: {
      center_x: Number,
      center_y: Number,
      width: Number,
      height: Number
    },
    class: { type: String, default: 'bird' },
    confidence: Number,
    /** YOLO26m cat at same IoU as this bird (no separate c* bird). */
    yoloCatConfidence: Number,
    tooFar: { type: Boolean, default: false },
    review: {
      status: {
        type: String,
        enum: ['confirmed', 'rejected', 'confirmed_pigeon', 'confirmed_chip', 'no_pigeon', 'no_chip', null],
        default: null
      },
      source: String,
      at: Date
    },
    origin_run_id: String
  }],
  // Append-only model passes. The capture-time pass has run_id "live".
  model_runs: [{
    run_id: { type: String, required: true },
    kind: { type: String, enum: ['live', 'replay'], default: 'live' },
    at: Date,
    image: { type: String, default: 'zoomed_image' },
    model: {
      name: String,
      version: String,
      confidence_threshold: Number,
      iou_threshold: Number
    },
    boxes: [{
      bird_id: String,
      class: String,
      confidence: Number,
      bbox: {
        x: Number,
        y: Number,
        width: Number,
        height: Number
      },
      position: {
        center_x: Number,
        center_y: Number,
        width: Number,
        height: Number
      },
      camera_source: {
        type: String,
        enum: ['tapo', 'raspberry-pi', 'local', 'both', 'unknown', 'direct', null]
      },
      iou_to_bird: Number,
      tooFar: { type: Boolean, default: false },
      review: {
        status: {
          type: String,
          enum: ['confirmed', 'rejected', 'confirmed_pigeon', 'confirmed_chip', 'no_pigeon', 'no_chip', null],
          default: null
        },
        source: String,
        at: Date
      }
    }]
  }],
  processedAt: {
    type: Date,
    default: Date.now
  },
  processingTime: Number, // in milliseconds; longest model run when models run in parallel
  cameraId: String,
  cameraName: String,
  /** One entry per model run on a camera still, including empty or failed runs. */
  modelChecks: [{
    modelId: String,
    name: String,
    runtime: String,
    cameraId: String,
    cameraName: String,
    cameraType: String,
    ok: { type: Boolean, default: true },
    error: String,
    processingTime: Number,
    detections: [{
      class: String,
      confidence: Number,
      bbox: {
        x: Number,
        y: Number,
        width: Number,
        height: Number
      },
      reaction: String,
      source_model: String,
      shoot: {
        water: Boolean,
        laser: Boolean,
        audio: Boolean,
        flash: Boolean
      }
    }]
  }],
  zoom_factor: {
    type: Number,
    default: 1.0
  },
  image_info: {
    original_size: {
      width: Number,
      height: Number
    },
    zoomed_size: {
      width: Number,
      height: Number
    }
  },
  model: {
    name: String,
    version: String
  },
  camera_source: {
    type: String,
    enum: ['tapo', 'raspberry-pi', 'direct', 'local', 'unknown'],
    default: 'unknown'
  },
  classification_status: {
    type: String,
    enum: ['unclassified', 'confirmed', 'rejected', 'confirmed_pigeon', 'confirmed_chip', 'no_pigeon', 'no_chip', null],
    default: null
  },
  /** Pigeon vs chip from main bird class — index-friendly list filters */
  subjectKind: {
    type: String,
    enum: ['pigeon', 'chip'],
    default: 'pigeon'
  },
  /** Main bird is a confirmed pigeon whose box is too small or too far for training. */
  tooFar: {
    type: Boolean,
    default: false
  },
  classifiedAt: {
    type: Date
  },
  temperature: {
    type: Number  // Temperatur in °C zum Zeitpunkt der Detection
  },
  camera_position: {
    rotation: {
      type: Number  // Rotation (0-360 Grad)
    },
    tilt: {
      type: Number  // Tilt (-180 bis 180 Grad)
    }
  },
  /**
   * Who drove save/shoot when cloud YOLO and ESP-P4 both saw the frame.
   * cloud = master (default); esp = only P4 found birds (cloud empty/miss).
   */
  detection_authority: {
    type: String,
    enum: ['cloud', 'esp'],
    default: 'cloud'
  },
  /** Shadow / parallel ESP-P4 /detect results (who saw what). */
  esp_parallel: {
    type: mongoose.Schema.Types.Mixed,
    default: undefined
  },
  // Bei Hardware-Monitor: ob bei dieser Detection geschossen wurde (Monitor war scharf)
  shotFired: {
    type: Boolean,
    default: false
  },
  // Welche Schuss-Aktionen bei dieser Detection aktiv waren (beim Speichern berechnet)
  shootActive: {
    water: { type: Boolean, default: false },
    laser: { type: Boolean, default: false },
    audio: { type: Boolean, default: false },
    flash: { type: Boolean, default: false }
  },
  // Wassertank-Sensor zum Schusszeitpunkt (true=OK, false=leer). Nur gesetzt wenn Wasser geplant war.
  watertank: {
    type: Boolean,
    default: undefined
  },
  // Slave (etc.) stills at scan/route pose; optional cloud YOLO (same model as master live run)
  scanPhotos: [{
    cameraId: String,
    cameraName: String,
    cameraType: String,
    /** ESP-P4 chip from /health (SC2336, OV5647, IMX708, …) */
    sensor: String,
    role: String,
    image: {
      url: String,
      filename: String,
      size: Number
    },
    pose: {
      rotation: Number,
      tilt: Number
    },
    capturedAt: {
      type: Date,
      default: Date.now
    },
    cloudYolo: {
      model: { name: String, version: String },
      detections: [{
        class: String,
        proposal: String,
        confidence: Number,
        bbox: {
          x: Number,
          y: Number,
          width: Number,
          height: Number
        },
        position: {
          center_x: Number,
          center_y: Number,
          width: Number,
          height: Number
        },
        source_model: String,
        reaction: String,
        shoot: {
          water: Boolean,
          laser: Boolean,
          audio: Boolean,
          flash: Boolean
        }
      }],
      imageInfo: {
        width: Number,
        height: Number
      },
      processingTime: Number
    }
  }],
  // Stills at aim pose, before shoot/deterrence (Foto vor Vertreibung)
  preShootPhotos: [{
    cameraId: String,
    cameraName: String,
    cameraType: String,
    sensor: String,
    role: String,
    image: {
      url: String,
      filename: String,
      size: Number
    },
    pose: {
      rotation: Number,
      tilt: Number
    },
    capturedAt: {
      type: Date,
      default: Date.now
    }
  }],
  // FOV-Kalibrierung (Shoot-Test): ein Sample pro Detection/Bild
  fovCalibration: {
    at: Date,
    converged: Boolean,
    error: String,
    scanPose: {
      rotation: Number,
      tilt: Number
    },
    autoAimPose: {
      rotation: Number,
      tilt: Number
    },
    finalPose: {
      rotation: Number,
      tilt: Number
    },
    offsetPx: {
      x: Number,
      y: Number
    },
    zoomFactor: Number,
    fovH: Number,
    fovV: Number,
    fovSollH: Number,
    fovSollV: Number,
    residualPx: {
      x: Number,
      y: Number
    },
    method: String,
    confidence: Number,
    iterations: Number,
    waypointNumber: Number,
    // true = manuell ausgerichtet (Steuerkreuz / Nachklicken), false/absent = Auto
    manual: Boolean,
    // Herkunft: auto | manual | post_shot | on_detection
    source: String,
    // Manuell aus Statistik/Median ausgeschlossen (Shoot-Test Batch)
    excluded: Boolean,
    excludedAt: Date
  }
}, {
  timestamps: true
});

detectionSchema.pre('save', function persistImagesBeforeSave(next) {
  try {
    persistDetectionImages(this);
    next();
  } catch (err) {
    next(err);
  }
});

// Index for efficient queries
detectionSchema.index({ device: 1, processedAt: -1 });
detectionSchema.index({ processedAt: -1 });
// For unclassified list (Tauben-Tinder): find by device + classification_status + sort by date
detectionSchema.index({ device: 1, classification_status: 1, processedAt: -1 });
detectionSchema.index({ device: 1, subjectKind: 1, classification_status: 1, processedAt: -1 });
// Covering index for GET /detections/statistics (30-day dashboard) – avoids reading full ~3MB docs
detectionSchema.index({ device: 1, processedAt: -1, classification_status: 1, temperature: 1 });
// Review queues (Modell erstellen): filter by replay model without full collection scan
detectionSchema.index({ device: 1, 'model_runs.model.name': 1, processedAt: -1 });

module.exports = mongoose.model('Detection', detectionSchema);
