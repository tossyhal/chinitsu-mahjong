use std::io::{self, Read, Write};

use chinitsu_engine_wasm::{evaluate, evaluate_finalization};

fn main() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let finalization = std::env::args().nth(1).as_deref() == Some("--finalize");
    loop {
        let mut header = [0; 4];
        if input.read(&mut header[..1])? == 0 {
            return Ok(());
        }
        input.read_exact(&mut header[1..])?;
        let len = u32::from_le_bytes(header) as usize;
        if len > 4096 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "frame too large",
            ));
        }
        let mut frame = vec![0; len];
        input.read_exact(&mut frame)?;
        let result = if finalization {
            evaluate_finalization(&frame)
        } else {
            evaluate(&frame)
        };
        output.write_all(&(result.len() as u32).to_le_bytes())?;
        output.write_all(&result)?;
        output.flush()?;
    }
}
