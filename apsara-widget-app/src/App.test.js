import { render, screen } from '@testing-library/react';
import App from './App';

test('renders Apsara Automation widget controls', () => {
  render(<App />);
  expect(screen.getByRole('button', { name: /start apsara voice automation/i })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /automation settings/i })).toBeInTheDocument();
});
