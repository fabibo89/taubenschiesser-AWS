import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Collapse,
  Container,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  LinearProgress,
  MenuItem,
  Paper,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography
} from '@mui/material';

const ROLE_LABEL = {
  live: 'Produktiv',
  replay: 'Nebenlauf',
  esp: 'ESP-P4'
};

function formatBytes(bytes) {
  if (bytes == null) return '—';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}

function formatInput(input) {
  if (!input || input.height == null || input.width == null) return '—';
  return `${input.width}×${input.height}`;
}

const Models = () => {
  const [models, setModels] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [job, setJob] = useState({ status: 'idle' });
  const [startingId, setStartingId] = useState(null);
  const [openClassesId, setOpenClassesId] = useState(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadName, setUploadName] = useState('');
  const [uploadRole, setUploadRole] = useState('replay');
  const [uploadFile, setUploadFile] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState('');
  const [espOpen, setEspOpen] = useState(false);
  const [espIp, setEspIp] = useState('');
  const [espBusy, setEspBusy] = useState(false);
  const [espNote, setEspNote] = useState('');
  const [espError, setEspError] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      const response = await axios.get('/api/models');
      setModels(response.data.models || []);
    } catch (err) {
      setError(err.response?.data?.error || 'Modelle konnten nicht geladen werden');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    let timer;
    let cancelled = false;
    const poll = async () => {
      try {
        const response = await axios.get('/api/models/replay');
        if (!cancelled) setJob(response.data || { status: 'idle' });
        if (!cancelled && response.data?.status === 'running') {
          timer = setTimeout(poll, 2000);
        }
      } catch (err) {
        if (!cancelled) setError(err.response?.data?.error || 'Laufstatus nicht verfügbar');
      }
    };
    poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [job.status]);

  const startRun = async (model) => {
    setStartingId(model.id);
    setError('');
    try {
      const response = await axios.post(`/api/models/${model.id}/replay`);
      setJob(response.data);
    } catch (err) {
      setError(err.response?.data?.error || 'Lauf konnte nicht gestartet werden');
    } finally {
      setStartingId(null);
    }
  };

  const openUpload = () => {
    setUploadName('');
    setUploadRole('replay');
    setUploadFile(null);
    setUploadProgress(0);
    setUploadError('');
    setUploadOpen(true);
  };

  const submitUpload = async () => {
    if (!uploadFile) {
      setUploadError('Bitte eine .onnx-Datei wählen');
      return;
    }
    setUploading(true);
    setUploadError('');
    setUploadProgress(0);
    try {
      const body = new FormData();
      body.append('model', uploadFile);
      body.append('name', uploadName.trim());
      body.append('role', uploadRole);
      const response = await axios.post('/api/models/upload', body, {
        onUploadProgress: (event) => {
          if (!event.total) return;
          setUploadProgress(Math.round((event.loaded / event.total) * 100));
        }
      });
      setModels(response.data.models || []);
      setUploadOpen(false);
    } catch (err) {
      setUploadError(err.response?.data?.error || 'Modell konnte nicht hochgeladen werden');
    } finally {
      setUploading(false);
    }
  };

  const openEsp = () => {
    setEspIp('');
    setEspNote('');
    setEspError('');
    setEspOpen(true);
  };

  const recordEsp = async (ip) => {
    setEspBusy(true);
    setEspNote('');
    setEspError('');
    setError('');
    try {
      const response = await axios.post('/api/models/esp', { ip });
      setModels(response.data.models || []);
      const saved = (response.data.saved || []).map((model) => model.name).join(', ');
      const failed = (response.data.failed || []).map((item) => `${item.ip}: ${item.error}`).join(' · ');
      setEspNote([saved && `Hinterlegt: ${saved}`, failed && `Nicht gelesen: ${failed}`].filter(Boolean).join(' — '));
    } catch (err) {
      setEspError(err.response?.data?.error || 'ESP-Modell konnte nicht gelesen werden');
    } finally {
      setEspBusy(false);
    }
  };

  const stopRun = async () => {
    setError('');
    try {
      const response = await axios.post('/api/models/replay/stop');
      setJob(response.data);
    } catch (err) {
      setError(err.response?.data?.error || 'Lauf konnte nicht gestoppt werden');
    }
  };

  return (
    <Container maxWidth="lg" sx={{ mt: 4, mb: 4 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 2, mb: 1 }}>
        <Typography variant="h4">
          Modelle
        </Typography>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
          <Button variant="outlined" onClick={openEsp}>
            ESP-Modell hinterlegen
          </Button>
          <Button variant="contained" onClick={openUpload}>
            Yolo-Modell hochladen
          </Button>
        </Box>
      </Box>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        Das Produktivmodell bleibt das, womit der Taubenschießer erkennt. Nebenläufe laden wir getrennt.
        Die Klassen kommen aus der Modelldatei. Übernommen werden nur die genutzten Klassen, aktuell bird und cat.
      </Typography>

      {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
      {job.status !== 'idle' && (
        <Alert
          severity={job.status === 'failed' ? 'error' : job.status === 'running' ? 'info' : 'success'}
          sx={{ mb: 2 }}
          action={job.status === 'running' ? (
            <Button color="inherit" size="small" onClick={stopRun}>Stopp</Button>
          ) : null}
        >
          {job.modelName || 'Lauf'}: {job.message || job.status}
          {job.total != null && ` — ${job.processed || 0}/${job.total}`}
          {` — gespeichert ${job.updated || 0}, übersprungen ${job.skipped || 0}, Fehler ${job.errors || 0}`}
        </Alert>
      )}

      <Paper>
        {loading ? (
          <Box display="flex" justifyContent="center" py={6}>
            <CircularProgress />
          </Box>
        ) : (
          <Table>
            <TableHead>
              <TableRow>
                <TableCell>Name</TableCell>
                <TableCell>Rolle</TableCell>
                <TableCell>Datei</TableCell>
                <TableCell>Laufzeit</TableCell>
                <TableCell>Auflösung</TableCell>
                <TableCell>Größe</TableCell>
                <TableCell>Klassen</TableCell>
                <TableCell>Tests</TableCell>
                <TableCell>Lauf</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {models.map((model) => {
                const artifacts = model.artifacts?.length ? model.artifacts : [null];
                const classes = model.classes || [];
                const used = new Set(model.usedClasses || []);
                const classesOpen = openClassesId === model.id;
                return (
                  <React.Fragment key={model.id}>
                  <TableRow>
                    <TableCell>
                      {model.name}
                      {model.isLiveFile && (
                        <Chip size="small" color="primary" label="geladen" sx={{ ml: 1 }} />
                      )}
                      {model.model_id && (
                        <Typography variant="caption" color="text.secondary" display="block">
                          {model.model_id}
                          {model.trained_at ? ` · trainiert ${model.trained_at}` : ''}
                          {model.quantized_at ? ` · quantisiert ${model.quantized_at}` : ''}
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell>
                      {ROLE_LABEL[model.role] || model.role}
                      {(model.hosts || []).map((host) => (
                        <Typography key={`${host.ip}:${host.port}`} variant="caption" color="text.secondary" display="block">
                          {host.ip}{host.deviceName ? ` · ${host.deviceName}` : ''}
                        </Typography>
                      ))}
                    </TableCell>
                    <TableCell>
                      {artifacts.map((artifact) => (
                        <Box key={artifact?.file || 'none'}>
                          {artifact?.file || '—'}
                          {artifact && !artifact.present && artifact.runtime !== 'esp-p4' && (
                            <Chip size="small" color="warning" label="fehlt" sx={{ ml: 1 }} />
                          )}
                        </Box>
                      ))}
                    </TableCell>
                    <TableCell>
                      {artifacts.map((artifact) => (
                        <Box key={`${artifact?.file || 'none'}-runtime`}>
                          {artifact?.runtime === 'esp-p4' ? (model.backend || 'esp-p4') : (artifact?.runtime || '—')}
                        </Box>
                      ))}
                    </TableCell>
                    <TableCell>
                      {artifacts.map((artifact) => (
                        <Box key={`${artifact?.file || 'none'}-input`}>
                          {artifact?.runtime === 'esp-p4' && model.imgsz ? `${model.imgsz}×${model.imgsz}` : formatInput(artifact?.input)}
                        </Box>
                      ))}
                    </TableCell>
                    <TableCell>
                      {artifacts.map((artifact) => (
                        <Box key={`${artifact?.file || 'none'}-size`}>{formatBytes(artifact?.bytes)}</Box>
                      ))}
                    </TableCell>
                    <TableCell>
                      {classes.length ? (
                        <Button
                          size="small"
                          onClick={() => setOpenClassesId(classesOpen ? null : model.id)}
                        >
                          {classes.length} Klassen
                        </Button>
                      ) : '—'}
                      {(model.usedClasses || []).length > 0 && (
                        <Typography variant="caption" color="text.secondary" display="block">
                          genutzt: {(model.usedClasses || []).join(', ')}
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell>{model.tests?.length ? model.tests.length : '—'}</TableCell>
                    <TableCell>
                      <Button
                        size="small"
                        variant="outlined"
                        disabled={
                          startingId === model.id
                          || job.status === 'running'
                          || !(model.artifacts || []).some((artifact) => artifact.runtime === 'onnx' && artifact.present)
                        }
                        onClick={() => startRun(model)}
                      >
                        {job.status === 'running' && job.modelId === model.id ? 'läuft' : 'Starten'}
                      </Button>
                    </TableCell>
                  </TableRow>
                  {classes.length > 0 && (
                    <TableRow>
                      <TableCell colSpan={9} sx={{ py: 0, borderBottom: classesOpen ? undefined : 0 }}>
                        <Collapse in={classesOpen} timeout="auto" unmountOnExit>
                          <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, py: 1.5 }}>
                            {classes.map((name) => (
                              <Chip
                                key={name}
                                size="small"
                                label={name}
                                color={used.has(name) ? 'primary' : 'default'}
                                variant={used.has(name) ? 'filled' : 'outlined'}
                              />
                            ))}
                          </Box>
                        </Collapse>
                      </TableCell>
                    </TableRow>
                  )}
                  </React.Fragment>
                );
              })}
            </TableBody>
          </Table>
        )}
      </Paper>

      <Dialog open={espOpen} onClose={() => !espBusy && setEspOpen(false)} fullWidth maxWidth="sm">
        <DialogTitle>ESP-Modell hinterlegen</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            Liest per IP, welches .espdl auf dem ESP-P4 läuft, und trägt es in catalog.json ein.
          </Typography>
          {espError && <Alert severity="error" sx={{ mb: 2 }}>{espError}</Alert>}
          {espNote && <Alert severity={espNote.includes('Nicht gelesen') ? 'warning' : 'success'} sx={{ mb: 2 }}>{espNote}</Alert>}
          <TextField
            label="ESP-IP"
            placeholder="192.168.10.97"
            value={espIp}
            onChange={(event) => setEspIp(event.target.value)}
            disabled={espBusy}
            fullWidth
          />
          {espBusy && <CircularProgress size={20} sx={{ mt: 2 }} />}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setEspOpen(false)} disabled={espBusy}>Schließen</Button>
          <Button
            variant="contained"
            disabled={espBusy || !espIp.trim()}
            onClick={() => recordEsp(espIp.trim())}
          >
            Von dieser IP lesen
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={uploadOpen} onClose={() => !uploading && setUploadOpen(false)} fullWidth maxWidth="sm">
        <DialogTitle>Yolo-Modell hochladen</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            Die ONNX-Datei kommt in den Modellordner. Name, Rolle und die gelesenen Klassen werden in catalog.json eingetragen.
            Das Produktivmodell des CV-Dienstes wechselt dadurch nicht.
          </Typography>
          {uploadError && <Alert severity="error" sx={{ mb: 2 }}>{uploadError}</Alert>}
          <Button variant="outlined" component="label" disabled={uploading} sx={{ mb: 2 }}>
            {uploadFile ? uploadFile.name : 'ONNX-Datei wählen'}
            <input
              hidden
              type="file"
              accept=".onnx,application/octet-stream"
              onChange={(event) => {
                const file = event.target.files?.[0] || null;
                setUploadFile(file);
                if (file && !uploadName.trim()) {
                  setUploadName(file.name.replace(/\.onnx$/i, ''));
                }
              }}
            />
          </Button>
          <TextField
            label="Name"
            value={uploadName}
            onChange={(event) => setUploadName(event.target.value)}
            fullWidth
            disabled={uploading}
            sx={{ mb: 2 }}
          />
          <TextField
            select
            label="Rolle"
            value={uploadRole}
            onChange={(event) => setUploadRole(event.target.value)}
            fullWidth
            disabled={uploading}
          >
            <MenuItem value="replay">Nebenlauf</MenuItem>
            <MenuItem value="live">Produktiv</MenuItem>
          </TextField>
          {uploading && (
            <Box sx={{ mt: 2 }}>
              <LinearProgress variant="determinate" value={uploadProgress} />
              <Typography variant="caption" color="text.secondary">{uploadProgress}%</Typography>
            </Box>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setUploadOpen(false)} disabled={uploading}>Abbrechen</Button>
          <Button variant="contained" onClick={submitUpload} disabled={uploading || !uploadFile}>
            Hochladen
          </Button>
        </DialogActions>
      </Dialog>
    </Container>
  );
};

export default Models;
