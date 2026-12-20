function lengthFor(status) {
  if (status < 0xf0) return (status & 0xe0) === 0xc0 ? 2 : 3;
  if (status === 0xf1 || status === 0xf3) return 2;
  if (status === 0xf2) return 3;
  if (status === 0xf6 || status >= 0xf8) return 1;
  return 0;
}

export function attachMidi(access, audio, input, output, onError) {
  let activeInput, activeOutput;
  let rawMessage = [];
  let runningStatus = 0;
  const receive = ({ data }) => audio.command('midiInput', 0, data).catch(onError);

  function attachInput() {
    const device = access.inputs.get(input.value);
    const connected = device?.state === 'connected' ? device : undefined;
    if (connected === activeInput) return;
    activeInput?.removeEventListener('midimessage', receive);
    activeInput = connected;
    activeInput?.addEventListener('midimessage', receive);
  }

  function attachOutput() {
    const device = access.outputs.get(output.value);
    const connected = device?.state === 'connected' ? device : undefined;
    if (connected === activeOutput) return;
    activeOutput = connected;
    rawMessage = [];
    runningStatus = 0;
  }

  function updateDevices() {
    for (const [select, devices] of [[input, access.inputs], [output, access.outputs]]) {
      const previous = select.value;
      select.replaceChildren(new Option('None', ''));
      for (const [id, device] of devices) {
        if (device.state === 'connected') select.add(new Option(device.name || id, id));
      }
      if (devices.get(previous)?.state === 'connected') select.value = previous;
    }
    attachInput();
    attachOutput();
  }

  function sendRaw(device, byte) {
    if (byte >= 0xf8) {
      device.send([byte]);
      return;
    }
    if (byte >= 0x80) {
      rawMessage = lengthFor(byte) ? [byte] : [];
      runningStatus = byte < 0xf0 ? byte : 0;
    } else if (rawMessage.length) {
      rawMessage.push(byte);
    } else if (runningStatus) {
      rawMessage = [runningStatus, byte];
    }
    if (rawMessage.length && rawMessage.length === lengthFor(rawMessage[0])) {
      const message = rawMessage;
      rawMessage = [];
      device.send(message);
    }
  }

  access.addEventListener('statechange', updateDevices);
  input.addEventListener('change', attachInput);
  output.addEventListener('change', attachOutput);
  audio.addEventListener('midi', ({ detail: { port, bytes, raw } }) => {
    const device = activeOutput;
    if (port !== 0 || device?.state !== 'connected') return;
    try {
      if (raw) sendRaw(device, bytes[0]);
      else device.send(bytes);
    } catch (error) {
      onError(error);
    }
  });
  updateDevices();
}
